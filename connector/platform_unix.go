//go:build !windows

package main

import (
	"context"
	"os"
	"syscall"
	"time"
)

// tryLock returns nil when another process holds the file. The system frees it when this
// process ends, however it ends.
func tryLock(path string) *os.File {
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil
	}
	if syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) != nil {
		file.Close()
		return nil
	}
	return file
}

// waitForParent returns when the program that started this one ends.
func waitForParent(ctx context.Context) {
	parent := os.Getppid()
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for os.Getppid() == parent {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
