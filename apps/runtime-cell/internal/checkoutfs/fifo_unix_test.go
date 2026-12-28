//go:build unix

package checkoutfs

import (
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// The threat: git checks out no FIFO, but a checkout the cell reads after the workload ran can hold one (or a
// device): Read opened it with no O_NONBLOCK and waited forever. It now opens without waiting and refuses what
// is not a regular file.
func TestReadNeverWaitsOnAFIFOInTheCheckout(t *testing.T) {
	checkout := t.TempDir()
	if err := syscall.Mkfifo(filepath.Join(checkout, "compose.yml"), 0o600); err != nil {
		t.Skip("no FIFOs here:", err)
	}
	done := make(chan error, 1)
	go func() { _, err := Read(checkout, "compose.yml", 1<<20); done <- err }()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("a FIFO was read as a checkout file")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Read waits on a FIFO")
	}
}
