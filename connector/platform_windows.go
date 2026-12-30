package main

import (
	"context"
	"os"
	"syscall"
)

// tryLock returns nil when another process holds the file. The system frees it when this
// process ends, however it ends.
func tryLock(path string) *os.File {
	name, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return nil
	}
	const noSharing = 0
	handle, err := syscall.CreateFile(name, syscall.GENERIC_WRITE, noSharing, nil, syscall.OPEN_ALWAYS, syscall.FILE_ATTRIBUTE_NORMAL, 0)
	if err != nil {
		return nil
	}
	return os.NewFile(uintptr(handle), path)
}

// waitForParent returns when the program that started this one ends. Windows keeps the old
// parent id after that, so asking for the id again would not tell.
func waitForParent(context.Context) {
	if parent, err := os.FindProcess(os.Getppid()); err == nil {
		_, _ = parent.Wait()
	}
}
