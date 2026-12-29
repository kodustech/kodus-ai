package buildstate

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

// A state's databases are read whole, at every level BuildKit keeps one, and
// nothing else: not a layer, not what a link points at, not a pipe (which
// would never end).
func TestWarmReadsTheDatabasesOfAState(t *testing.T) {
	dir, outside := t.TempDir(), t.TempDir()
	write := func(p string, n int) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, make([]byte, n), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write(filepath.Join(dir, "cache.db"), 10)
	write(filepath.Join(dir, "runc-overlayfs", "metadata_v2.db"), 2*warmChunk+7)
	write(filepath.Join(dir, "runc-overlayfs", "snapshots", "metadata.db"), 100)
	write(filepath.Join(dir, "runc-overlayfs", "snapshots", "snapshots", "1", "fs", "app.db"), 1000)
	write(filepath.Join(outside, "secret.db"), 1000)
	if err := os.Symlink(filepath.Join(outside, "secret.db"), filepath.Join(dir, "linked.db")); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Mkfifo(filepath.Join(dir, "pipe.db"), 0o600); err != nil {
		t.Fatal(err)
	}
	if n, want := warmMetadata(dir), int64(10+2*warmChunk+7+100); n != want {
		t.Fatalf("read %d bytes, want %d", n, want)
	}
	if n := warmMetadata(filepath.Join(dir, "gone")); n != 0 {
		t.Fatalf("read %d bytes of a state that is not there", n)
	}
}
