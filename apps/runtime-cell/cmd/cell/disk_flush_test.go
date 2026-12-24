package main

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

// fakeDisk makes a disk's sysfs directory and its dev/block link.
func fakeDisk(t *testing.T, sys, dev, dir string, files map[string]string) string {
	t.Helper()
	at := filepath.Join(sys, "devices", dir)
	for name, content := range files {
		p := filepath.Join(at, name)
		if err := os.MkdirAll(filepath.Dir(p), 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	links := filepath.Join(sys, "dev", "block")
	if err := os.MkdirAll(links, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(at, filepath.Join(links, dev)); err != nil {
		t.Fatal(err)
	}
	return at
}

func cacheOf(t *testing.T, disk string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(disk, "queue", "write_cache")) //nolint:gosec // G304: the test's directory
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// A fleet host's work directory is in a file on a partition of the data disk:
// both disks stop flushing, and a disk under neither keeps its cache.
func TestSkipDiskFlushesFollowsAFileSystemInAFile(t *testing.T) {
	sys := t.TempDir()
	loop := fakeDisk(t, sys, "7:0", "loop0", map[string]string{"queue/write_cache": "write back", "loop/backing_file": "/root/work.xfs\n"})
	data := fakeDisk(t, sys, "253:32", "vdc", map[string]string{"queue/write_cache": "write back"})
	fakeDisk(t, sys, "253:33", "vdc/vdc1", map[string]string{"partition": "1"})
	root := fakeDisk(t, sys, "253:16", "vdb", map[string]string{"queue/write_cache": "write back"})
	on := map[string]string{"/root/work": "7:0", "/root/work.xfs": "253:33"}
	got, err := skipDiskFlushes(sys, "/root/work", func(p string) (string, error) { return on[p], nil })
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(got, []string{"loop0", "vdc"}) {
		t.Errorf("changed %v", got)
	}
	if cacheOf(t, loop) != "write through" || cacheOf(t, data) != "write through" || cacheOf(t, root) != "write back" {
		t.Errorf("loop %q, data %q, root %q", cacheOf(t, loop), cacheOf(t, data), cacheOf(t, root))
	}
}

// A path on no block device (an overlay's, a FUSE's) changes nothing.
func TestSkipDiskFlushesWithoutADisk(t *testing.T) {
	got, err := skipDiskFlushes(t.TempDir(), "/work", func(string) (string, error) { return "0:42", nil })
	if err == nil || len(got) != 0 {
		t.Errorf("changed %v, err %v", got, err)
	}
	gone := errors.New("gone")
	if _, err := skipDiskFlushes(t.TempDir(), "/work", func(string) (string, error) { return "", gone }); !errors.Is(err, gone) {
		t.Errorf("err %v", err)
	}
}
