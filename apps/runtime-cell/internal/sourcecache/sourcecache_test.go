package sourcecache

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func digest(body []byte) (string, int64) {
	sum := sha256.Sum256(body)
	return hex.EncodeToString(sum[:]), int64(len(body))
}

// fakeHub counts downloads and writes body the way tarball's hub download
// does: a new file in dir, returned only when it is whole.
type fakeHub struct {
	body  []byte
	calls atomic.Int32
	gate  chan struct{} // when set, each download waits for it to close
}

func (h *fakeHub) download(ctx context.Context, dir string) (string, error) {
	h.calls.Add(1)
	if h.gate != nil {
		select {
		case <-h.gate:
		case <-ctx.Done():
			return "", ctx.Err()
		}
	}
	f, err := os.CreateTemp(dir, "repo-*.tar.gz")
	if err != nil {
		return "", err
	}
	if _, err := f.Write(h.body); err != nil {
		return "", err
	}
	return f.Name(), f.Close()
}

type logLines struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (l *logLines) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.Write(p)
}

// fetches are the source.cache.fetch lines logged so far.
func (l *logLines) fetches(t *testing.T) []map[string]any {
	t.Helper()
	l.mu.Lock()
	defer l.mu.Unlock()
	var out []map[string]any
	for _, line := range strings.Split(strings.TrimSpace(l.buf.String()), "\n") {
		if line == "" {
			continue
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(line), &m); err != nil {
			t.Fatalf("log line %q: %v", line, err)
		}
		if m["msg"] == "source.cache.fetch" {
			out = append(out, m)
		}
	}
	return out
}

type clockT struct {
	mu sync.Mutex
	t  time.Time
}

func (c *clockT) now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = c.t.Add(time.Second) // every use is later than the one before
	return c.t
}

func open(t *testing.T, maxBytes int64) (*Cache, *logLines, string) {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "hub-source-cache")
	lines := &logLines{}
	clk := &clockT{t: time.Date(2026, 12, 10, 0, 0, 0, 0, time.UTC)}
	c, err := Open(Options{Dir: dir, MaxBytes: maxBytes, Log: slog.New(slog.NewJSONHandler(lines, nil)), Now: clk.now})
	if err != nil {
		t.Fatal(err)
	}
	return c, lines, dir
}

func fetch(t *testing.T, c *Cache, h *fakeHub) string {
	t.Helper()
	sha, size := digest(h.body)
	path, release, err := c.Fetch(context.Background(), nil, sha, size, h.download)
	if err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(b, h.body) {
		t.Fatalf("fetched file %q %v", b, err)
	}
	release()
	return path
}

// A miss downloads and keeps the archive under its digest, read-only; the
// next fetch of that digest is a hit that never calls the hub.
func TestAMissStoresAndAHitAvoidsTheHub(t *testing.T) {
	c, lines, dir := open(t, 1<<20)
	h := &fakeHub{body: []byte("archive of the base commit")}
	sha, size := digest(h.body)

	path := fetch(t, c, h)
	if path != filepath.Join(dir, sha) {
		t.Fatalf("entry at %s, want %s", path, filepath.Join(dir, sha))
	}
	info, err := os.Stat(path)
	if err != nil || info.Mode().Perm() != 0o400 {
		t.Fatalf("entry mode %v %v", info, err)
	}
	if d, _ := os.Stat(dir); d.Mode().Perm() != 0o700 {
		t.Fatalf("cache dir mode %v", d.Mode().Perm())
	}
	fetch(t, c, h)
	if n := h.calls.Load(); n != 1 {
		t.Fatalf("hub downloads %d, want 1", n)
	}
	got := lines.fetches(t)
	if len(got) != 2 || got[0]["outcome"] != OutcomeMiss || got[1]["outcome"] != OutcomeHit {
		t.Fatalf("fetch lines %v", got)
	}
	if got[0]["hubBytes"] != float64(size) || got[1]["hubBytes"] != float64(0) || got[1]["bytes"] != float64(size) {
		t.Fatalf("bytes fields %v", got)
	}
	// An upper-case digest names the same entry.
	if _, release, err := c.Fetch(context.Background(), nil, strings.ToUpper(sha), size, h.download); err != nil || h.calls.Load() != 1 {
		t.Fatalf("upper-case digest: %v, downloads %d", err, h.calls.Load())
	} else {
		release()
	}
}

// An entry whose bytes changed on disk (same size, so a size check alone
// would pass it) is discarded and downloaded again, never handed out.
func TestACorruptEntryIsDiscardedAndRefetched(t *testing.T) {
	c, lines, _ := open(t, 1<<20)
	h := &fakeHub{body: []byte("archive of the base commit")}
	path := fetch(t, c, h)

	if err := os.Chmod(path, 0o600); err != nil {
		t.Fatal(err)
	}
	corrupt := bytes.ToUpper(h.body)
	if err := os.WriteFile(path, corrupt, 0o600); err != nil {
		t.Fatal(err)
	}
	fetch(t, c, h) // fails the test when the bytes read are not the archive
	if n := h.calls.Load(); n != 2 {
		t.Fatalf("hub downloads %d, want 2", n)
	}
	got := lines.fetches(t)
	if last := got[len(got)-1]; last["outcome"] != OutcomeMiss || last["discarded"] != true {
		t.Fatalf("last fetch line %v", last)
	}
	// A truncated entry is discarded too.
	if err := os.Chmod(path, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, h.body[:3], 0o600); err != nil {
		t.Fatal(err)
	}
	fetch(t, c, h)
	if n := h.calls.Load(); n != 3 {
		t.Fatalf("hub downloads %d, want 3", n)
	}
	if c.total != int64(len(h.body)) {
		t.Fatalf("accounted %d bytes, want %d", c.total, len(h.body))
	}
}

// The entries never hold more than the cap once no claim reads them: the
// least recently used goes first, and one being read is kept.
func TestEvictionKeepsTheCapLeastRecentlyUsedFirst(t *testing.T) {
	c, _, dir := open(t, 250)
	a := &fakeHub{body: bytes.Repeat([]byte("a"), 100)}
	b := &fakeHub{body: bytes.Repeat([]byte("b"), 100)}
	d := &fakeHub{body: bytes.Repeat([]byte("d"), 100)}
	fetch(t, c, a)
	fetch(t, c, b)
	fetch(t, c, a) // a is now the most recent
	fetch(t, c, d) // 300 > 250: b goes
	shaA, _ := digest(a.body)
	shaB, _ := digest(b.body)
	shaD, _ := digest(d.body)
	if _, err := os.Stat(filepath.Join(dir, shaB)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("least recently used entry still there: %v", err)
	}
	for _, sha := range []string{shaA, shaD} {
		if _, err := os.Stat(filepath.Join(dir, sha)); err != nil {
			t.Fatalf("recent entry evicted: %v", err)
		}
	}
	if c.total > 250 || len(c.entries) != 2 {
		t.Fatalf("total %d, entries %d", c.total, len(c.entries))
	}

	// An entry a claim still reads is never evicted; it goes once released.
	sha, size := digest(a.body)
	pathA, releaseA, err := c.Fetch(context.Background(), nil, sha, size, a.download)
	if err != nil {
		t.Fatal(err)
	}
	e := &fakeHub{body: bytes.Repeat([]byte("e"), 100)}
	f := &fakeHub{body: bytes.Repeat([]byte("f"), 100)}
	fetch(t, c, e)
	fetch(t, c, f) // a is the oldest, but read: d, then e, go instead
	if _, err := os.Stat(pathA); err != nil {
		t.Fatalf("an entry in use was evicted: %v", err)
	}
	releaseA()
	if c.total > 250 {
		t.Fatalf("total %d past the cap after release", c.total)
	}

	// Entries a previous process left are counted and trimmed on Open.
	again, err := Open(Options{Dir: dir, MaxBytes: 100})
	if err != nil {
		t.Fatal(err)
	}
	if again.total > 100 || len(again.entries) != 1 {
		t.Fatalf("reopened: total %d, entries %d", again.total, len(again.entries))
	}
}

// An archive larger than the cap is downloaded and used once, never kept.
func TestAnArchivePastTheCapIsNotKept(t *testing.T) {
	c, lines, dir := open(t, 10)
	h := &fakeHub{body: []byte("more than ten bytes")}
	path := fetch(t, c, h)
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("bypass file left behind: %v", err)
	}
	if des, _ := os.ReadDir(dir); len(des) != 0 {
		t.Fatalf("cache holds %d files", len(des))
	}
	if got := lines.fetches(t); len(got) != 1 || got[0]["outcome"] != OutcomeBypass {
		t.Fatalf("fetch lines %v", got)
	}
}

// Claims of one commit that start together download it once: the others
// wait for the first and read its entry.
func TestConcurrentFetchesOfOneDigestDownloadOnce(t *testing.T) {
	c, lines, _ := open(t, 1<<20)
	h := &fakeHub{body: []byte("archive of the base commit"), gate: make(chan struct{})}
	sha, size := digest(h.body)
	const claims = 8
	var wg sync.WaitGroup
	errs := make(chan error, claims)
	for range claims {
		wg.Go(func() {
			path, release, err := c.Fetch(context.Background(), nil, sha, size, h.download)
			if err != nil {
				errs <- err
				return
			}
			defer release()
			b, err := os.ReadFile(path)
			if err == nil && !bytes.Equal(b, h.body) {
				err = errors.New("wrong bytes")
			}
			errs <- err
		})
	}
	// Let the first download start while the others queue behind it.
	for h.calls.Load() == 0 {
		time.Sleep(time.Millisecond)
	}
	close(h.gate)
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	if n := h.calls.Load(); n != 1 {
		t.Fatalf("hub downloads %d, want 1", n)
	}
	misses := 0
	for _, l := range lines.fetches(t) {
		if l["outcome"] == OutcomeMiss {
			misses++
		}
	}
	if misses != 1 {
		t.Fatalf("misses %d, want 1", misses)
	}
	for _, e := range c.entries {
		if e.pins != 0 {
			t.Fatalf("pins %d after every release", e.pins)
		}
	}
}

// A failed download keeps nothing, and the next fetch tries again.
func TestAFailedDownloadKeepsNothing(t *testing.T) {
	c, lines, dir := open(t, 1<<20)
	h := &fakeHub{body: []byte("archive")}
	sha, size := digest(h.body)
	boom := errors.New("hub went away")
	if _, _, err := c.Fetch(context.Background(), nil, sha, size, func(context.Context, string) (string, error) { return "", boom }); !errors.Is(err, boom) {
		t.Fatalf("err %v", err)
	}
	if des, _ := os.ReadDir(dir); len(des) != 0 {
		t.Fatalf("cache holds %d files", len(des))
	}
	if got := lines.fetches(t); len(got) != 1 || got[0]["outcome"] != OutcomeFailed || got[0]["hubBytes"] != float64(0) {
		t.Fatalf("fetch lines %v", got)
	}
	fetch(t, c, h)
	if h.calls.Load() != 1 {
		t.Fatalf("downloads %d", h.calls.Load())
	}
	// A download of the wrong size is never kept.
	other := &fakeHub{body: []byte("not seven bytes long")}
	if _, _, err := c.Fetch(context.Background(), nil, strings.Repeat("ab", 32), 7, other.download); err == nil {
		t.Fatal("a download of the wrong size was kept")
	}
}

// The name of an entry is the digest the hub sent, validated: anything else
// is refused before a download, and a stray file in the directory is removed
// on Open.
func TestDigestsAreValidatedAndStrayFilesRemoved(t *testing.T) {
	c, _, dir := open(t, 1<<20)
	h := &fakeHub{body: []byte("archive")}
	for _, sha := range []string{"", "../../etc/passwd", strings.Repeat("g", 64), strings.Repeat("a", 63)} {
		if _, _, err := c.Fetch(context.Background(), nil, sha, 7, h.download); !errors.Is(err, ErrDigest) {
			t.Fatalf("digest %q: %v", sha, err)
		}
	}
	if _, _, err := c.Fetch(context.Background(), nil, strings.Repeat("a", 64), 0, h.download); !errors.Is(err, ErrDigest) {
		t.Fatalf("size 0: %v", err)
	}
	if h.calls.Load() != 0 {
		t.Fatal("a refused digest downloaded")
	}
	for _, name := range []string{"repo-123.tar.gz", "notes"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Chmod(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := Open(Options{Dir: dir, MaxBytes: 1 << 20}); err != nil {
		t.Fatal(err)
	}
	if des, _ := os.ReadDir(dir); len(des) != 0 {
		t.Fatalf("stray files kept: %d", len(des))
	}
	if d, _ := os.Stat(dir); d.Mode().Perm() != 0o700 {
		t.Fatalf("dir mode %v", d.Mode().Perm())
	}
	if _, err := Open(Options{Dir: dir}); err == nil {
		t.Fatal("a cap of 0 opened a cache")
	}
}

// A hit is pinned before it is hashed: a miss of another digest that needs
// room while the hit hashes never evicts it, so the hit hands out a file
// that is still there (and the cell does not crash on a vanished entry).
func TestAHitBeingHashedIsNeverEvicted(t *testing.T) {
	c, _, dir := open(t, 10)
	a := &fakeHub{body: []byte("aaaaaa")}
	fetch(t, c, a)
	shaA, sizeA := digest(a.body)

	hashed, resume := make(chan struct{}), make(chan struct{})
	c.verify = func(path string, size int64, sum []byte) error {
		err := verify(path, size, sum)
		close(hashed)
		<-resume
		return err
	}
	type result struct {
		path    string
		release func()
		err     error
	}
	hit := make(chan result, 1)
	go func() {
		p, r, err := c.Fetch(context.Background(), nil, shaA, sizeA, a.download)
		hit <- result{p, r, err}
	}()
	<-hashed
	b := &fakeHub{body: []byte("bbbbbbbb")} // 6+8 > 10: wants a evicted
	fetch(t, c, b)
	close(resume)
	got := <-hit
	if got.err != nil {
		t.Fatal(got.err)
	}
	defer got.release()
	if got.path != filepath.Join(dir, shaA) {
		t.Fatalf("hit at %s", got.path)
	}
	if body, err := os.ReadFile(got.path); err != nil || !bytes.Equal(body, a.body) {
		t.Fatalf("hit file %q %v", body, err)
	}
	if n := a.calls.Load(); n != 1 {
		t.Fatalf("hub downloads of a %d, want 1", n)
	}
}

// Misses of different digests in parallel each reserve their room before
// downloading, so together they evict what the cap needs instead of each
// finding the same free bytes.
func TestParallelMissesReserveTheirRoom(t *testing.T) {
	c, _, dir := open(t, 10)
	old := &fakeHub{body: []byte("oooo")}
	fetch(t, c, old)
	shaOld, _ := digest(old.body)

	gate := make(chan struct{})
	a := &fakeHub{body: []byte("aaaaaa"), gate: gate}
	b := &fakeHub{body: []byte("bbbbbb"), gate: gate}
	var wg sync.WaitGroup
	for _, h := range []*fakeHub{a, b} {
		wg.Go(func() {
			sha, size := digest(h.body)
			_, release, err := c.Fetch(context.Background(), nil, sha, size, h.download)
			if err != nil {
				t.Error(err)
				return
			}
			release()
		})
	}
	for a.calls.Load() == 0 || b.calls.Load() == 0 {
		time.Sleep(time.Millisecond)
	}
	// 4 kept + 6 + 6 downloading > 10: the old entry is gone before the
	// downloads write.
	if _, err := os.Stat(filepath.Join(dir, shaOld)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("old entry kept while two misses download: %v", err)
	}
	close(gate)
	wg.Wait()
	if c.reserved != 0 {
		t.Fatalf("reserved %d after the downloads", c.reserved)
	}
	if c.total > 10 {
		t.Fatalf("total %d past the cap", c.total)
	}
}
