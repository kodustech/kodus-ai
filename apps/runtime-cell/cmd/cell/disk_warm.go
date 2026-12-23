package main

import (
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/diskwarm"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/tarball"
)

// hotBlocksFile is the list a template's host leaves in the cell's work
// directory, which the template's disk keeps.
const hotBlocksFile = "hot-blocks"

// repoCacheDir holds the archives of the code this cell fetched, in the
// cell's work directory.
const repoCacheDir = "repo-cache"

// warmDisk starts reading ahead the code the template this host was made from
// carries and then what the template says its app needs, and returns the recorder for the template this host may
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
		// The code first: a claim's fetch extracts it before its app reads a
		// block of the list, and beside the list's read it waits for the disk.
		began := time.Now()
		if n := (&tarball.RepoCache{Dir: filepath.Join(st.WorkDir, repoCacheDir)}).ReadAhead(ctx); n > 0 {
			log.Info("repo.warm", "bytes", n, "ms", time.Since(began).Milliseconds())
		}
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
