//go:build unix

package coverage

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// The threat: failedWrites lists a regular coverage file, then endsWithBrace opened its path with os.Open, which
// follows a link and waits on a FIFO: a service that swapped the file for a FIFO (or a link to one) between the two
// held the sweep of every claim forever. It now opens with no link followed and no wait, and reads only a regular file.
func TestEndsWithBraceNeverWaitsOnAFIFOOrFollowsALink(t *testing.T) {
	dir := t.TempDir()
	fifo := filepath.Join(dir, "coverage-1-1-0.json")
	if err := syscall.Mkfifo(fifo, 0o600); err != nil {
		t.Skip("no FIFOs here:", err)
	}
	outside := filepath.Join(t.TempDir(), "host-file")
	if err := os.WriteFile(outside, []byte(`{"a":1}`), 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "coverage-2-1-0.json")
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal(err)
	}
	done := make(chan [2]bool, 1)
	go func() { done <- [2]bool{endsWithBrace(fifo, 16), endsWithBrace(link, 7)} }()
	select {
	case got := <-done:
		if got[0] || got[1] {
			t.Fatalf("a FIFO or a link was read as a coverage file: %v", got)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("endsWithBrace waits on a FIFO")
	}
}
