package main

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
)

var computerIDPattern = regexp.MustCompile(`^[0-9a-f]{32}$`)

// stateDir is apart from the config, because a config copied to another computer must not
// take the name of this one along.
func stateDir() (string, error) {
	dir := os.Getenv("XDG_STATE_HOME")
	if dir == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		dir = filepath.Join(home, ".local", "state")
	}
	dir = filepath.Join(dir, "ramal")
	return dir, os.MkdirAll(dir, 0o700)
}

// computerID names this computer to the hub, so a task that started here is only ever
// continued here. It is created once and kept.
func computerID() (string, error) {
	dir, err := stateDir()
	if err != nil {
		return "", err
	}
	path := filepath.Join(dir, "computer-id")
	file, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err == nil {
		random := make([]byte, 16)
		_, _ = rand.Read(random)
		_, err = file.WriteString(hex.EncodeToString(random))
		err = errors.Join(err, file.Close())
	}
	if err != nil && !errors.Is(err, os.ErrExist) {
		return "", err
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	if !computerIDPattern.Match(data) {
		return "", fmt.Errorf("%s is damaged. Delete it and start again", path)
	}
	return string(data), nil
}

// lockConnector makes sure only one process on this computer uses the token.
func lockConnector(token string) (*os.File, error) {
	dir, err := stateDir()
	if err != nil {
		return nil, err
	}
	name := sha256.Sum256([]byte(token))
	lock := tryLock(filepath.Join(dir, fmt.Sprintf("connect-%x.lock", name[:8])))
	if lock == nil {
		return nil, errors.New("ramal connect is already running on this computer with this token")
	}
	return lock, nil
}
