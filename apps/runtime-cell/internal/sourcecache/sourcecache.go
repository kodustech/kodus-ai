// Package sourcecache keeps the archives a cell downloaded from the hub
// (claim.acquire repoSource "hub") on the host, by the SHA-256 the control
// plane sent with the claim, so a commit several claims check out (a PR's
// base, the default branch's head) leaves the hub, and AWS, once per host
// instead of once per claim.
//
// The directory belongs to the cell agent alone (0700, files 0400): it is
// never inside a claim's directory or a machine's mount, so the code of a
// claim never reads or writes it. An entry's name is the digest the hub
// sent, never a value from the checkout.
package sourcecache

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"time"
)

// Options configure a cache.
type Options struct {
	// Dir is the cache's directory, created 0700 when missing. It must be a
	// directory of the cell's own (<workdir>/hub-source-cache), never one a
	// claim or a machine mounts.
	Dir string
	// MaxBytes is the most the entries hold together; past it the least
	// recently used entry that no claim is reading goes first. An archive
	// larger than MaxBytes is downloaded and used once, never kept. It must
	// be positive: a cap of 0 is no cache, which the caller expresses by
	// not opening one.
	MaxBytes int64
	// Log gets the cache's own lines (an entry left from an earlier run that
	// was removed, an eviction). Each fetch logs on the caller's logger.
	Log *slog.Logger
	// Now is the time of a use; nil: time.Now.
	Now func() time.Time
}

// Cache is the host's archives by digest. Safe for concurrent use; one
// process owns its directory.
type Cache struct {
	dir string
	max int64
	log *slog.Logger
	now func() time.Time
	// verify hashes a kept entry before a hit hands it out (a field so a
	// test can hold a hit between the hash and the hand-out).
	verify func(path string, size int64, sum []byte) error

	mu      sync.Mutex
	entries map[string]*entry
	total   int64
	// reserved is the bytes of the misses downloading now: each counts
	// against the cap from before its download, so misses of different
	// digests in parallel never each find the same room.
	reserved int64
	// busy holds the digests a fetch is checking or downloading; a second
	// fetch of the same digest waits for the channel to close, then finds
	// the entry, so one host downloads a digest once.
	busy map[string]chan struct{}
}

type entry struct {
	size int64
	used time.Time
	pins int
}

// ErrDigest means the digest is not 64 hex characters or the size is not
// positive; nothing was fetched.
var ErrDigest = errors.New("sourcecache: the digest is not a sha256 with a size")

// Outcomes of a fetch, the "outcome" field of its log line.
const (
	OutcomeHit    = "hit"    // the cached file matched; nothing downloaded
	OutcomeMiss   = "miss"   // downloaded and kept
	OutcomeBypass = "bypass" // larger than the cap: downloaded, used once, not kept
	OutcomeFailed = "failed" // the download failed; nothing kept
)

// Open opens (or creates) the cache in o.Dir. Files a previous process left
// that are not a whole entry (a download cut by a restart, any other name)
// are removed, and the entries are trimmed to the cap.
func Open(o Options) (*Cache, error) {
	if o.Dir == "" || o.MaxBytes <= 0 {
		return nil, errors.New("sourcecache: a directory and a positive cap are required")
	}
	if o.Log == nil {
		o.Log = slog.New(slog.DiscardHandler)
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	if err := os.MkdirAll(o.Dir, 0o700); err != nil {
		return nil, fmt.Errorf("sourcecache: %w", err)
	}
	// An existing directory keeps its mode on MkdirAll: close it to the cell.
	if err := os.Chmod(o.Dir, 0o700); err != nil { //nolint:gosec // G302: a directory needs its x bit; 0700 is the cell alone
		return nil, fmt.Errorf("sourcecache: %w", err)
	}
	c := &Cache{dir: o.Dir, max: o.MaxBytes, log: o.Log, now: o.Now, verify: verify, entries: map[string]*entry{}, busy: map[string]chan struct{}{}}
	des, err := os.ReadDir(o.Dir)
	if err != nil {
		return nil, fmt.Errorf("sourcecache: %w", err)
	}
	for _, de := range des {
		name := de.Name()
		info, err := de.Info()
		if err != nil {
			continue
		}
		if !validKey(name) || !info.Mode().IsRegular() {
			// RemoveAll: a directory under any other name is not ours either.
			if err := os.RemoveAll(filepath.Join(o.Dir, name)); err != nil {
				return nil, fmt.Errorf("sourcecache: %w", err)
			}
			c.log.Info("source.cache.stale_removed")
			continue
		}
		c.entries[name] = &entry{size: info.Size(), used: info.ModTime()}
		c.total += info.Size()
	}
	c.mu.Lock()
	c.evictLocked(0)
	c.mu.Unlock()
	return c, nil
}

// Fetch returns a file holding exactly size bytes whose SHA-256 is sha
// (lower- or upper-case hex): the cached one when it still matches, else the
// one download writes, which is then kept. download writes the archive into
// a new file in dir and returns its path only when its size and SHA-256 are
// the ones asked (tarball's hub download checks both while it writes); on
// any error it leaves no file. release must be called once the
// file was read: until then the entry is never evicted. log gets the
// fetch's one line (source.cache.fetch: outcome, bytes, hubBytes, ms).
func (c *Cache) Fetch(ctx context.Context, log *slog.Logger, sha string, size int64, download func(ctx context.Context, dir string) (string, error)) (path string, release func(), err error) {
	sum, err := hex.DecodeString(sha)
	if err != nil || len(sum) != sha256.Size || size <= 0 {
		return "", nil, ErrDigest
	}
	key := hex.EncodeToString(sum)
	if log == nil {
		log = c.log
	}
	start := c.now()
	outcome, discarded := OutcomeFailed, false
	defer func() {
		hubBytes := size
		if outcome == OutcomeHit || outcome == OutcomeFailed {
			hubBytes = 0
		}
		c.mu.Lock()
		cached, entries := c.total, len(c.entries)
		c.mu.Unlock()
		log.Info("source.cache.fetch", "outcome", outcome, "bytes", size, "hubBytes", hubBytes, "discarded", discarded,
			"ms", c.now().Sub(start).Milliseconds(), "cachedBytes", cached, "entries", entries)
	}()

	if size > c.max {
		// Never kept: written in the cache's directory (the cell's own, on
		// the work disk) and removed once read.
		p, err := download(ctx, c.dir)
		if err != nil {
			return "", nil, err
		}
		outcome = OutcomeBypass
		var once sync.Once
		return p, func() { once.Do(func() { _ = os.Remove(p) }) }, nil
	}

	if err := c.claim(ctx, key); err != nil {
		return "", nil, err
	}
	defer c.unclaim(key)

	final := filepath.Join(c.dir, key)
	// The entry is pinned before it is hashed, so a fetch of another digest
	// that evicts meanwhile never takes it from under this one.
	c.mu.Lock()
	e, known := c.entries[key]
	if known {
		e.pins++
	}
	c.mu.Unlock()
	if known {
		// Every hit is hashed again before it is used. The file is 0400 in a
		// 0700 directory of the cell, so only the cell or root can change it,
		// but it outlives the process and its disk (a host restored from a
		// snapshot, a bit flip, an operator's copy); the checkout a claim
		// builds and the gate reads must be the commit the control plane
		// named, and the extraction that follows reads the whole file anyway,
		// so one more sequential read is the cheap part of a hit. Trusting
		// the size alone would let a same-size corrupt file through.
		if err := c.verify(final, size, sum); err == nil {
			now := c.now()
			c.mu.Lock()
			e.used = now
			c.mu.Unlock()
			_ = os.Chtimes(final, time.Time{}, now) // the next process's LRU order; atime is often off (noatime)
			outcome = OutcomeHit
			return final, c.releaser(key), nil
		}
		discarded = true
		c.mu.Lock()
		e.pins--
		c.mu.Unlock()
		c.drop(key)
	}

	c.mu.Lock()
	c.evictLocked(size) // room for this one before it is written
	c.reserved += size
	c.mu.Unlock()
	tmp, err := download(ctx, c.dir)
	c.mu.Lock()
	c.reserved -= size
	c.mu.Unlock()
	if err != nil {
		return "", nil, err
	}
	// download checked size and digest while writing; the size is asked of
	// the file again so a wrong Download never grows the cache past its cap.
	info, err := os.Stat(tmp)
	if err == nil && info.Size() != size {
		err = errors.New("sourcecache: the download is not the size asked")
	}
	if err == nil {
		err = os.Chmod(tmp, 0o400)
	}
	if err == nil {
		err = os.Rename(tmp, final)
	}
	if err != nil {
		_ = os.Remove(tmp)
		return "", nil, fmt.Errorf("sourcecache: %w", err)
	}
	now := c.now()
	_ = os.Chtimes(final, time.Time{}, now)
	c.mu.Lock()
	if e := c.entries[key]; e != nil {
		// A corrupt entry another claim still read was not dropped; the
		// rename replaced its file (that claim keeps the inode it opened).
		c.total += size - e.size
		e.size, e.used = size, now
		e.pins++
	} else {
		c.entries[key] = &entry{size: size, used: now, pins: 1}
		c.total += size
	}
	c.evictLocked(0)
	c.mu.Unlock()
	outcome = OutcomeMiss
	return final, c.releaser(key), nil
}

// claim makes this fetch the only one working on key, waiting for another
// that is.
func (c *Cache) claim(ctx context.Context, key string) error {
	for {
		c.mu.Lock()
		ch, held := c.busy[key]
		if !held {
			c.busy[key] = make(chan struct{})
			c.mu.Unlock()
			return nil
		}
		c.mu.Unlock()
		select {
		case <-ch:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

func (c *Cache) unclaim(key string) {
	c.mu.Lock()
	ch := c.busy[key]
	delete(c.busy, key)
	c.mu.Unlock()
	close(ch)
}

func (c *Cache) releaser(key string) func() {
	var once sync.Once
	return func() {
		once.Do(func() {
			c.mu.Lock()
			defer c.mu.Unlock()
			if e := c.entries[key]; e != nil && e.pins > 0 {
				e.pins--
			}
			c.evictLocked(0)
		})
	}
}

// drop removes an entry that no longer matches its digest. Only the fetch
// that claimed key calls it; an entry being read by another claim is never
// dropped, since that claim hashed it before reading it.
func (c *Cache) drop(key string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e := c.entries[key]
	if e == nil || e.pins > 0 {
		return
	}
	_ = os.Remove(filepath.Join(c.dir, key))
	delete(c.entries, key)
	c.total -= e.size
}

// evictLocked removes the least recently used entries no fetch is reading
// until room more bytes fit under the cap beside the misses downloading
// now, or nothing unread is left (an entry in use stays, so the cap can be
// exceeded while claims read).
func (c *Cache) evictLocked(room int64) {
	room += c.reserved
	if c.total+room <= c.max {
		return
	}
	keys := make([]string, 0, len(c.entries))
	for k, e := range c.entries {
		if e.pins == 0 {
			keys = append(keys, k)
		}
	}
	sort.Slice(keys, func(i, j int) bool { return c.entries[keys[i]].used.Before(c.entries[keys[j]].used) })
	for _, k := range keys {
		if c.total+room <= c.max {
			return
		}
		e := c.entries[k]
		if err := os.Remove(filepath.Join(c.dir, k)); err != nil && !errors.Is(err, os.ErrNotExist) {
			c.log.Warn("source.cache.evict.failed", "error", err.Error())
			continue
		}
		delete(c.entries, k)
		c.total -= e.size
		c.log.Info("source.cache.evicted", "bytes", e.size, "cachedBytes", c.total)
	}
}

// verify reports whether the file at path is size bytes with SHA-256 sum.
func verify(path string, size int64, sum []byte) error {
	f, err := os.Open(path) //nolint:gosec // G304: path is the cache's directory and a validated hex digest
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()
	info, err := f.Stat()
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Size() != size {
		return errors.New("sourcecache: cached size differs")
	}
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return err
	}
	if !bytes.Equal(h.Sum(nil), sum) {
		return errors.New("sourcecache: cached digest differs")
	}
	return nil
}

func validKey(name string) bool {
	if len(name) != 2*sha256.Size {
		return false
	}
	for _, r := range name {
		if (r < '0' || r > '9') && (r < 'a' || r > 'f') {
			return false
		}
	}
	return true
}
