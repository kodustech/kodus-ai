package main

import (
	"log/slog"
	"path/filepath"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/sourcecache"
)

// sourceCacheDir is the host cache of hub archives: in the cell's work
// directory, beside claims/, compose/ and machines/, never inside one, so no
// claim's directory or machine mount reaches it.
func sourceCacheDir(workDir string) string { return filepath.Join(workDir, "hub-source-cache") }

// openSourceCache opens the host's cache of hub archives at its cap
// (-hub-source-cache-mb, positive here).
func openSourceCache(st settings, log *slog.Logger) (*sourcecache.Cache, error) {
	return sourcecache.Open(sourcecache.Options{Dir: sourceCacheDir(st.WorkDir), MaxBytes: int64(st.HubSourceCacheMB) << 20, Log: log})
}
