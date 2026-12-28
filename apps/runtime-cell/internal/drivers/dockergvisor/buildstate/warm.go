package buildstate

import (
	"io"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

// buildkitd maps its metadata databases (metadata_v2.db is over 100 MB on a
// large repository) and reads them page by page, in no order, before it
// answers. On a disk restored from a snapshot each page is a cold read: the
// daemon took 16 to 107 s to start, against 2 s once read (seven hosts,
// 2026-12-22), and a builder that gave up on it built from nothing. Read once
// in order and in parallel they are in memory when it starts.
const (
	warmChunk   = 4 << 20
	warmReaders = 8
	// maxWarmBytes bounds what one environment's databases may pull in.
	maxWarmBytes = 1 << 30
)

// Warm reads the environment's metadata databases in the background, for the
// build that will map them (or a view of them: a reflink shares its blocks).
// Called as a claim starts, it runs while the claim's code downloads. It takes
// no hold: a state that goes away meanwhile ends the read. Settle waits for it.
func (s *Store) Warm(org, env string) {
	if org == "" || env == "" {
		return
	}
	dir := s.EnvDir(org, env)
	s.warming.Add(1)
	go func() {
		defer s.warming.Done()
		began := time.Now()
		if n := warmMetadata(dir); n > 0 {
			s.log.Info("build.state.warmed", "key", filepath.Base(dir), "bytes", n, "ms", time.Since(began).Milliseconds())
		}
	}()
}

// warmMetadata reads every database of a BuildKit state and returns the bytes
// read. The state was written by a builder: only regular files are read, never
// through a link in their place, and never more than maxWarmBytes.
func warmMetadata(dir string) int64 {
	type chunk struct {
		f        *os.File
		off, len int64
	}
	var files []*os.File
	defer func() {
		for _, f := range files {
			_ = f.Close()
		}
	}()
	var chunks []chunk
	left := int64(maxWarmBytes)
	// BuildKit's own databases, its worker's, and the worker's snapshotter's.
	for _, level := range []string{"*.db", "*/*.db", "*/*/*.db"} {
		paths, err := filepath.Glob(filepath.Join(dir, filepath.FromSlash(level)))
		if err != nil {
			continue
		}
		for _, p := range paths {
			f, err := os.OpenFile(p, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0) //nolint:gosec // G304: a name under the cell's own state directory; O_NOFOLLOW refuses a link, O_NONBLOCK a pipe
			if err != nil {
				continue
			}
			files = append(files, f)
			info, err := f.Stat()
			if err != nil || !info.Mode().IsRegular() {
				continue
			}
			for off, size := int64(0), info.Size(); off < size && left > 0; off += warmChunk {
				n := min(warmChunk, size-off, left)
				chunks = append(chunks, chunk{f, off, n})
				left -= n
			}
		}
	}
	var read atomic.Int64
	work := make(chan chunk)
	var readers sync.WaitGroup
	for range min(warmReaders, len(chunks)) {
		readers.Add(1)
		go func() {
			defer readers.Done()
			for c := range work {
				n, _ := io.Copy(io.Discard, io.NewSectionReader(c.f, c.off, c.len))
				read.Add(n)
			}
		}()
	}
	for _, c := range chunks {
		work <- c
	}
	close(work)
	readers.Wait()
	return read.Load()
}
