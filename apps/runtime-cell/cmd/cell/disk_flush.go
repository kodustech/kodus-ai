package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

// maxDiskLevels bounds how many disks skipDiskFlushes follows under a path.
const maxDiskLevels = 4

// skipDiskFlushes tells the kernel that the disks under path keep no volatile
// cache, so an fsync there sends no flush and returns once its own blocks are
// written. Only for a host thrown away with its one claim (disposableHost):
// what a power loss would take is worth nothing there. It names the disks it
// changed.
//
// The work directory of a fleet host is a file system in a file on the data
// disk: a flush of it writes out every dirty page of that file, whoever wrote
// it, and then flushes the data disk. An fsync took 28 to 1,263 ms there and 0
// to 15 ms without the flushes, and a host's boot sends 300 to 1,150 of them:
// Docker's, BuildKit's and Postgres's (2026-12-24).
func skipDiskFlushes(sys, path string, deviceOf func(string) (string, error)) ([]string, error) {
	var changed []string
	for range maxDiskLevels {
		dev, err := deviceOf(path)
		if err != nil {
			return changed, err
		}
		dir, err := filepath.EvalSymlinks(filepath.Join(sys, "dev", "block", dev))
		if err != nil {
			return changed, fmt.Errorf("the disk of %s: %w", path, err)
		}
		if _, err := os.Stat(filepath.Join(dir, "partition")); err == nil {
			dir = filepath.Dir(dir) // the queue is the whole disk's
		}
		if err := os.WriteFile(filepath.Join(dir, "queue", "write_cache"), []byte("write through"), 0o600); err != nil {
			return changed, err
		}
		changed = append(changed, filepath.Base(dir))
		backing, err := os.ReadFile(filepath.Join(dir, "loop", "backing_file")) //nolint:gosec // G304: sysfs
		if errors.Is(err, os.ErrNotExist) {
			return changed, nil
		}
		if err != nil {
			return changed, err
		}
		path = strings.TrimSpace(string(backing))
	}
	return changed, nil
}

// blockDeviceOf is the "major:minor" of the device path's file system is on.
func blockDeviceOf(path string) (string, error) {
	var st unix.Stat_t
	if err := unix.Stat(path, &st); err != nil {
		return "", fmt.Errorf("stat %s: %w", path, err)
	}
	dev := uint64(st.Dev) //nolint:unconvert // int32 on darwin
	return fmt.Sprintf("%d:%d", unix.Major(dev), unix.Minor(dev)), nil
}
