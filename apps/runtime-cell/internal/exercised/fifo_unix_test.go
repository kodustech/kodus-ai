//go:build unix

package exercised

import (
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// The threat: a Run's services write the coverage directory, and a process can swap a coverage file for a FIFO
// after the listing. ReadBounded opened it with no O_NONBLOCK and waited forever for a writer, holding the reader
// (and the sweep's compaction) of every claim. It now opens without waiting and refuses what is not a regular file.
func TestReadBoundedNeverWaitsOnAFIFOSwappedIntoTheCoverageDirectory(t *testing.T) {
	p := filepath.Join(t.TempDir(), "coverage-1-1-0.json")
	if err := syscall.Mkfifo(p, 0o600); err != nil {
		t.Skip("no FIFOs here:", err)
	}
	done := make(chan error, 1)
	go func() { _, err := ReadBounded(p, 1<<20); done <- err }()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("a FIFO was read as a coverage file")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("ReadBounded waits on a FIFO")
	}
}
