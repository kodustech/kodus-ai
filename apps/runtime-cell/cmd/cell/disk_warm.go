package main

import (
	"context"
	"log/slog"
	"os"
	"path/filepath"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/diskwarm"
)

// hotBlocksFile is the list a template's host leaves in the cell's work
// directory, which the template's disk keeps.
const hotBlocksFile = "hot-blocks"

// warmDisk starts reading ahead what the template this host was made from
// says its app needs, and returns the recorder for the template this host may
// become, with what stops the read. Only a fleet host (the seal unit is
// installed) is made from a template or becomes one; any other gets neither.
func warmDisk(log *slog.Logger, unitFile string, st settings) (*diskwarm.Recorder, func(context.Context) error) {
	if _, err := os.Stat(unitFile); err != nil || !st.DiskWarm || st.DockerDataRoot == "" {
		return nil, func(context.Context) error { return nil }
	}
	file := filepath.Join(st.WorkDir, hotBlocksFile)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		diskwarm.Read(ctx, log, file, st.DockerDataRoot)
	}()
	return diskwarm.NewRecorder(log, file, st.DockerDataRoot), func(ctx context.Context) error {
		cancel()
		select {
		case <-done:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}
