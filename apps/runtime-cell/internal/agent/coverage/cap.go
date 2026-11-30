package coverage

import (
	"errors"
	"path/filepath"
	"slices"
	"strings"
	"sync"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/exercised"
)

// The bound of a claim's coverage directory. The services write it as a
// bind, outside their writable layer's storage_opt cap, so the directory
// is a tmpfs of its own: past its size or DirFiles a write fails (ENOSPC)
// inside the PR's process, and nothing reaches the host's disk. Its size is
// a sixteenth of the host's memory (a tmpfs holds memory only for what is
// written), between MinDirBytes and MaxDirBytes: an app of many processes
// writes a whole V8 file from each, and Sweep folds them as it goes, so the
// size is the room between two sweeps, never the coverage a Run keeps (that
// is bounded by exercised.MaxCoverageBytes once folded). A mount that fills
// anyway is claim.coverage.full and the claim's lines are unknown (Sweep).
const (
	MinDirBytes = 128 << 20
	MaxDirBytes = 512 << 20
	DirFiles    = 4*exercised.MaxCoverageFiles + exercised.MaxStartMarkers
)

// dirBytesFor is the size of the tmpfs on a host with memTotal bytes of
// memory (zero when unknown: MinDirBytes).
func dirBytesFor(memTotal uint64) int {
	return int(min(max(memTotal/16, MinDirBytes), MaxDirBytes)) //nolint:gosec // G115: bounded by MaxDirBytes
}

// ErrUncapped means the coverage directory could not be bounded, so the claim
// is not instrumented.
var ErrUncapped = errors.New("coverage: the coverage directory cannot be capped")

// Capper bounds a claim's coverage directory. Cap leaves dir a mount of at
// most MaxDirBytes and DirFiles, or fails; a dir capped already stays as it
// is (a reset's boot). Release takes the cap off, and does nothing to a dir
// that has none. Recover takes off the caps a cell that stopped without
// its releases left under claims (<workdir>/claims), and says how many.
type Capper interface {
	Cap(dir string) error
	Release(dir string) error
	Recover(claims string) (int, error)
}

// FakeCap is a Capper for tests: it records the dirs it capped, or fails
// with Err.
type FakeCap struct {
	Err    error
	mu     sync.Mutex
	capped []string
}

func (f *FakeCap) Cap(dir string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.Err != nil {
		return f.Err
	}
	if !slices.Contains(f.capped, dir) {
		f.capped = append(f.capped, dir)
	}
	return nil
}

func (f *FakeCap) Release(dir string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.capped = slices.DeleteFunc(f.capped, func(d string) bool { return d == dir })
	return nil
}

// Recover takes off every cap under claims.
func (f *FakeCap) Recover(claims string) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := len(f.capped)
	f.capped = slices.DeleteFunc(f.capped, func(d string) bool { return strings.HasPrefix(d, claims+string(filepath.Separator)) })
	return n - len(f.capped), nil
}

// Capped is the dirs capped now.
func (f *FakeCap) Capped() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.capped)
}
