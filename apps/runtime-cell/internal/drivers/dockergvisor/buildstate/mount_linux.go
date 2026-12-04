//go:build linux

package buildstate

import (
	"fmt"
	"os"
	"strings"
	"syscall"
)

// overlayMounter mounts the read-only view of an environment's BuildKit
// state with the kernel's overlayfs (the cell runs as root). volatile: the
// view ignores fsync (VolatileMounter).
type overlayMounter struct{ volatile bool }

func (m overlayMounter) Overlay(lower, upper, work, target string) error {
	for _, p := range []string{lower, upper, work} {
		if strings.ContainsAny(p, ",:") {
			return fmt.Errorf("buildstate: overlay path %q has a separator", p)
		}
	}
	err := syscall.Mount("overlay", target, "overlay", syscall.MS_NOSUID|syscall.MS_NODEV, overlayOptions(lower, upper, work, m.volatile))
	// A kernel before 5.10 has no volatile: the view is mounted as before.
	if err == syscall.EINVAL && m.volatile {
		err = syscall.Mount("overlay", target, "overlay", syscall.MS_NOSUID|syscall.MS_NODEV, overlayOptions(lower, upper, work, false))
	}
	return err
}

func (overlayMounter) Unmount(target string) error {
	return syscall.Unmount(target, syscall.MNT_DETACH)
}

func (overlayMounter) Mounted(under string) ([]OverlayMount, error) {
	f, err := os.Open("/proc/self/mountinfo")
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	return parseOverlayMounts(f, under)
}

func DefaultMounter() Mounter { return overlayMounter{} }

// VolatileMounter is DefaultMounter with views that ignore fsync (overlayfs
// volatile). For a host whose disk ends with its Run: a build's layer
// extraction syncs every file, and on a disk whose flush costs tens of
// milliseconds (agent37, 2026-12-04: 1000 files 45 s, volatile 0.04 s) a
// cold base image takes longer to unpack than a boot waits. Never for a host
// whose disk is saved (a template's): its data may still be in memory.
func VolatileMounter() Mounter { return overlayMounter{volatile: true} }

func FreeBytes(path string) (int64, error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return 0, err
	}
	return int64(st.Bavail) * int64(st.Bsize), nil //nolint:gosec // G115: a block count from statfs fits in int64 on any real disk
}
