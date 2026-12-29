package main

import (
	"context"
	"io"
)

func waitForNews(ctx context.Context, stdin io.Reader, stderr io.Writer) int { return 0 }
func doctor(ctx context.Context, stdout io.Writer) int                       { return 0 }
