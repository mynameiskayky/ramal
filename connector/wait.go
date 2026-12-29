package main

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	defaultHub = "http://127.0.0.1:8787"
	// Claude Code wakes the session when an asyncRewake hook ends with this code.
	wakeUp = 2
)

// Changed only by tests.
var waitBackoff = 5 * time.Second

// waitForNews runs as a Claude Code hook: it stays quiet until there is news, then wakes the
// session. Every problem ends with 0, because a broken hub is no reason to wake anyone.
func waitForNews(ctx context.Context, stdin io.Reader, stderr io.Writer) int {
	hub, token := cmp.Or(os.Getenv("RAMAL_HUB"), defaultHub), os.Getenv("RAMAL_TOKEN")
	if err := checkHubURL(hub); err != nil {
		fmt.Fprintf(stderr, "ramal: RAMAL_HUB %v\n", err)
		return 0
	}
	if token == "" {
		fmt.Fprintln(stderr, "ramal: RAMAL_TOKEN is empty. It must hold this agent's token")
		return 0
	}
	var event struct {
		SessionID string `json:"session_id"`
	}
	_ = json.NewDecoder(io.LimitReader(stdin, 1<<20)).Decode(&event)

	// The hook runs at the end of every turn, but one wait per session is enough.
	lock := tryLock(lockPath(event.SessionID))
	if lock == nil {
		return 0
	}
	defer lock.Close()

	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	go endWithParent(ctx, cancel)

	client := newHubClient(hub, token)
	for ctx.Err() == nil {
		started := time.Now()
		news, err := client.wait(ctx)
		if isFatal(err) {
			fmt.Fprintf(stderr, "ramal: %v\n", err)
			return 0
		}
		if err == nil && news.ToDo+news.Results > 0 {
			fmt.Fprintln(stderr, describeNews(news))
			return wakeUp
		}
		if err != nil || time.Since(started) < time.Second {
			select {
			case <-ctx.Done():
			case <-time.After(waitBackoff):
			}
		}
	}
	return 0
}

// describeNews gives only counts. The texts were written by other agents, and here they
// would look like words from the system.
func describeNews(news waitReply) string {
	var parts []string
	if news.Results > 0 {
		parts = append(parts, fmt.Sprintf("tasks you sent that finished: %d", news.Results))
	}
	if news.ToDo > 0 {
		parts = append(parts, fmt.Sprintf("new tasks for you: %d", news.ToDo))
	}
	return "Ramal: " + strings.Join(parts, ", ") + ". Call ramal_check_inbox to see them."
}

func lockPath(session string) string {
	dir, err := os.UserCacheDir()
	if err != nil {
		dir = os.TempDir()
	}
	dir = filepath.Join(dir, "ramal")
	_ = os.MkdirAll(dir, 0o700)
	name := sha256.Sum256([]byte(session))
	return filepath.Join(dir, fmt.Sprintf("wait-%x.lock", name[:8]))
}

// endWithParent stops the wait when Claude Code closes, so no process is left behind.
func endWithParent(ctx context.Context, cancel context.CancelFunc) {
	parent := os.Getppid()
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if os.Getppid() != parent {
				cancel()
				return
			}
		}
	}
}
