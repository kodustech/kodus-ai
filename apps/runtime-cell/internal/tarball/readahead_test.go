package tarball

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// A restored host reads ahead the archive its next claim extracts: the last
// used of each repository, whole, and nothing else in the cache.
func TestReadAheadReadsTheLastUsedArchiveOfEachRepository(t *testing.T) {
	c := &RepoCache{Dir: t.TempDir()}
	if n := c.ReadAhead(context.Background()); n != 0 {
		t.Fatalf("an empty cache read %d bytes", n)
	}
	now := time.Now()
	write := func(path string, size int, used time.Time) {
		t.Helper()
		if err := os.WriteFile(path, bytes.Repeat([]byte{1}, size), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path, used, used); err != nil {
			t.Fatal(err)
		}
	}
	const last, other = 3*aheadChunk + 7, 11
	write(c.file("one", strings.Repeat("a", 40)), 1000, now.Add(-time.Hour))
	write(c.file("one", strings.Repeat("b", 40)), last, now)
	write(c.file("two", strings.Repeat("c", 40)), other, now)
	write(filepath.Join(c.Dir, "download.tmp"), 5000, now)
	if n := c.ReadAhead(context.Background()); n != last+other {
		t.Fatalf("read %d bytes, want %d", n, last+other)
	}
	stopped, cancel := context.WithCancel(context.Background())
	cancel()
	if n := c.ReadAhead(stopped); n != 0 {
		t.Fatalf("a stopped read ahead read %d bytes", n)
	}
}
