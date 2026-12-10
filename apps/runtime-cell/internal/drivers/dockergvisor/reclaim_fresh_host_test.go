package dockergvisor

import (
	"os"
	"testing"
)

// A host booted from an environment template snapshot has no <WorkDir>/cache
// until its first build exports one. The first periodic sweep measured the
// free space of that directory (statfs, which fails with ENOENT on a path that
// is not there) and logged disk.reclaim.failed "no such file or directory".
// No cache directory means no cache to evict: it is not a reclaim error.
func TestReclaimDiskOnAHostWithoutACacheDirectoryIsNotAnError(t *testing.T) {
	d, _, _ := statefulDriver(t)
	d.cfg.BuildStateMinFreeBytes = 100
	// Like syscall.Statfs: the path must exist.
	d.hooksForTest().freeBytes = func(p string) (int64, error) {
		if _, err := os.Stat(p); err != nil {
			return 0, err
		}
		return 10, nil
	}
	if err := d.ReclaimDisk(); err != nil {
		t.Fatalf("reclaim on a fresh host: %v", err)
	}
}
