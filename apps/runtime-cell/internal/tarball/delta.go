package tarball

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/commitsha"
)

// RepoCache keeps the tarballs this cell downloaded, by repository and
// commit, under one directory of its work dir (0700, never mounted). A host
// made from an environment's template carries the tarball of the commit the
// setup built, so a claim of that commit extracts it with no download, and a
// claim of another commit downloads only what differs (FetchOptions.Delta).
// Safe for concurrent use; one process owns the directory.
type RepoCache struct {
	Dir string
	// Keep is how many commits of one repository stay (the newest by use);
	// 0 keeps 2.
	Keep int
	mu   sync.Mutex
	// repos holds one lock per repository: its delta state is one git
	// directory, written by one fetch at a time.
	repos map[string]*sync.Mutex
}

func repoTag(repoKey string) string {
	h := sha256.Sum256([]byte(repoKey))
	return hex.EncodeToString(h[:8])
}

func (c *RepoCache) lock(repoKey string) func() {
	c.mu.Lock()
	if c.repos == nil {
		c.repos = map[string]*sync.Mutex{}
	}
	m := c.repos[repoTag(repoKey)]
	if m == nil {
		m = &sync.Mutex{}
		c.repos[repoTag(repoKey)] = m
	}
	c.mu.Unlock()
	m.Lock()
	return m.Unlock
}

func (c *RepoCache) file(repoKey, sha string) string {
	return filepath.Join(c.Dir, repoTag(repoKey)+"-"+sha+".tar.gz")
}

// stateDir is where the repository's delta source keeps its own state.
func (c *RepoCache) stateDir(repoKey string) string {
	return filepath.Join(c.Dir, repoTag(repoKey)+".git")
}

type cachedCommit struct {
	sha  string
	path string
	used time.Time
}

// commits are the repository's cached commits, the last used first.
func (c *RepoCache) commits(repoKey string) []cachedCommit {
	tag := repoTag(repoKey) + "-"
	entries, _ := os.ReadDir(c.Dir)
	var out []cachedCommit
	for _, e := range entries {
		sha := strings.TrimSuffix(strings.TrimPrefix(e.Name(), tag), ".tar.gz")
		if !strings.HasPrefix(e.Name(), tag) || !commitsha.Valid(sha) {
			continue
		}
		fi, err := e.Info()
		if err != nil || !fi.Mode().IsRegular() {
			continue
		}
		out = append(out, cachedCommit{sha, filepath.Join(c.Dir, e.Name()), fi.ModTime()})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].used.After(out[j].used) })
	return out
}

// put moves a downloaded tarball into the cache and drops the repository's
// oldest beyond Keep.
func (c *RepoCache) put(repoKey, sha, src string) error {
	if err := os.MkdirAll(c.Dir, 0o700); err != nil {
		return err
	}
	if err := os.Rename(src, c.file(repoKey, sha)); err != nil {
		return err
	}
	keep := c.Keep
	if keep <= 0 {
		keep = 2
	}
	for i, e := range c.commits(repoKey) {
		if i >= keep {
			_ = os.Remove(e.path)
		}
	}
	return nil
}

// FileOp is one path of a commit's tree that differs from another commit's:
// removed, or written with the blob's content and mode.
type FileOp struct {
	Path   string
	Delete bool
	Blob   string      // the blob id to write, when not Delete
	Mode   os.FileMode // 0o644, 0o755, or fs.ModeSymlink: the blob is the link's target
	// Alone, on a .gitattributes: every path of its directory in the new
	// commit is an op too, so it decides nothing of a path left as it was.
	Alone bool
}

// Difference is what turns one commit's tree into another's.
type Difference struct {
	// Ops remove the paths head's attributes keep out of its archive.
	Ops []FileOp
	// Blobs hands each blob's content to each, in any order, once per id.
	Blobs func(ctx context.Context, each func(id string, size int64, r io.Reader) error) error
}

// DeltaSource answers how two commits of one repository differ, with the
// claim's download token, keeping its own state in dir between calls. A
// difference it cannot express as FileOps (a submodule) is an error, and the fetch downloads the whole tarball.
type DeltaSource interface {
	// Seed makes sha a commit later Diffs can start from.
	Seed(ctx context.Context, token, dir, sha string) error
	Diff(ctx context.Context, token, dir, base, head string) (*Difference, error)
}

// deltaTimeout bounds one delta: past it the whole download is the surer way.
const deltaTimeout = 90 * time.Second

// fromCache builds dest from the cache: the commit's own tarball, else the
// last used commit's tarball plus what differs, both at once. ok false: dest
// is left empty and the caller downloads the whole tarball; why says what
// stopped the cache.
func fromCache(ctx context.Context, o FetchOptions, dest string) (st Stats, ok bool, why string) {
	have := o.Cache.commits(o.RepoKey)
	for _, c := range have {
		if c.sha != o.SHA {
			continue
		}
		if err := mayRead(ctx, o); err != nil {
			return Stats{}, false, "cached tarball: " + err.Error()
		}
		st, err := o.Extractor.Extract(ctx, c.path, dest)
		if err != nil {
			clearDir(dest)
			return Stats{}, false, "cached tarball: " + err.Error()
		}
		touch(c.path)
		st.Source = SourceCached
		return st, true, ""
	}
	if len(have) == 0 {
		return Stats{}, false, "no cached commit"
	}
	if o.Whole {
		return Stats{}, false, "a setup keeps its commit whole"
	}
	if o.Delta == nil {
		return Stats{}, false, "no delta source"
	}
	base := have[0]
	ctx, cancel := context.WithTimeout(ctx, deltaTimeout)
	defer cancel()
	type answer struct {
		d   *Difference
		err error
	}
	diff := make(chan answer, 1)
	go func() {
		d, err := o.Delta.Diff(ctx, o.Token, o.Cache.stateDir(o.RepoKey), base.sha, o.SHA)
		if err != nil {
			cancel() // no use in extracting the rest of the base
		}
		diff <- answer{d, err}
	}()
	st, err := o.Extractor.Extract(ctx, base.path, dest)
	got := <-diff
	switch {
	case got.err != nil:
		clearDir(dest)
		return Stats{}, false, "delta: " + got.err.Error()
	case err != nil:
		clearDir(dest)
		return Stats{}, false, "cached tarball: " + err.Error()
	}
	if err := applyDifference(ctx, dest, got.d, st, DefaultLimits); err != nil {
		clearDir(dest)
		return Stats{}, false, "delta apply: " + err.Error()
	}
	touch(base.path)
	st.Source, st.DeltaBase, st.DeltaFiles = SourceDelta, base.sha, len(got.d.Ops)
	return st, true, ""
}

const (
	aheadReaders = 32
	aheadChunk   = 1 << 20
	// aheadBytes bounds what ReadAhead brings into memory.
	aheadBytes = 1 << 30
)

// ReadAhead reads each repository's last used archive into the page cache, in
// parallel, before any claim asks for it, and returns how many bytes it read.
// A host restored from a template reads its disk from the provider's storage:
// the extraction, one read after another beside the disk's own read-ahead
// (internal/diskwarm), took 38 to 40 s after its claim, and 11 to 14 s with
// the archive read first (agent37, 2026-12-23). What it cannot read, the
// extraction reads itself.
func (c *RepoCache) ReadAhead(ctx context.Context) int64 {
	files, _ := filepath.Glob(filepath.Join(c.Dir, "*.tar.gz"))
	type archive struct {
		path string
		used time.Time
		size int64
	}
	last := map[string]archive{}
	for _, f := range files {
		tag, _, ok := strings.Cut(filepath.Base(f), "-")
		st, err := os.Stat(f)
		if !ok || err != nil {
			continue
		}
		if have, ok := last[tag]; !ok || st.ModTime().After(have.used) {
			last[tag] = archive{f, st.ModTime(), st.Size()}
		}
	}
	var read int64
	for _, a := range last {
		if read+a.size <= aheadBytes {
			read += readParallel(ctx, a.path)
		}
	}
	return read
}

// readParallel reads the file at path, aheadReaders parts at a time, and
// keeps nothing of it.
func readParallel(ctx context.Context, path string) int64 {
	f, err := os.Open(path) //nolint:gosec // G304: the cell's own cache file
	if err != nil {
		return 0
	}
	defer func() { _ = f.Close() }()
	var next, read atomic.Int64
	var wg sync.WaitGroup
	for range aheadReaders {
		wg.Go(func() {
			buf := make([]byte, aheadChunk)
			for ctx.Err() == nil {
				n, err := f.ReadAt(buf, (next.Add(1)-1)*aheadChunk)
				read.Add(int64(n))
				if err != nil {
					return
				}
			}
		})
	}
	wg.Wait()
	return read.Load()
}

// mayRead asks the forge, with the claim's token, for the commit's archive
// without downloading it: a cached copy is given only to a token the forge
// would give it to. (A delta asks by fetching what differs.)
func mayRead(ctx context.Context, o FetchOptions) error {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodHead, o.URL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+o.Token)
	c := http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	if o.Client != nil {
		c.Transport = o.Client.Transport
	}
	resp, err := c.Do(req)
	if err != nil {
		return err
	}
	_ = resp.Body.Close()
	if resp.StatusCode >= http.StatusBadRequest {
		return fmt.Errorf("the forge answered status %d for it", resp.StatusCode)
	}
	return nil
}

func touch(p string) { now := time.Now(); _ = os.Chtimes(p, now, now) }

func clearDir(dir string) {
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		_ = os.RemoveAll(filepath.Join(dir, e.Name()))
	}
}

// opPath refuses what Extract refuses: an absolute, non-canonical or ".."
// path, a NUL or backslash, and any .git segment (hooks, config).
func opPath(p string) error {
	switch {
	case p == "", strings.ContainsRune(p, 0), strings.Contains(p, `\`), strings.HasPrefix(p, "/"):
		return &RefusedError{p, "bad path"}
	case path.Clean(p) != p || p == ".":
		return &RefusedError{p, "non-canonical path"}
	}
	for _, s := range strings.Split(p, "/") {
		if s == ".." || strings.EqualFold(s, ".git") {
			return &RefusedError{p, "path outside the tree or into .git"}
		}
	}
	return nil
}

// archiveAttribute is a .gitattributes attribute that makes git archive write
// something else than the blob, or leave the path out. A commit that changes
// a file with one may change paths it does not touch, so it refuses the delta
// (FileOp.Alone says when it cannot).
var archiveAttribute = regexp.MustCompile(`(?m)^[^#\n]*\s(export-ignore|export-subst|ident|eol=crlf|working-tree-encoding=|filter=)`)

// applyDifference removes and writes each path under dest through an os.Root,
// so nothing lands outside it; a directory where a file goes, or a link on
// the way out of dest, refuses the delta. The tree it leaves is held to the
// limits of an extraction, counted from base's (what a removal frees is not
// given back): past them the whole archive decides. Links are made last, by
// the extraction's own rules, and then every link of the tree is checked, since
// one that changed can turn where another leads; a link an extraction would
// leave out or refuse is an error here, for the whole archive to decide.
func applyDifference(ctx context.Context, dest string, d *Difference, base Stats, lim Limits) error {
	root, err := os.OpenRoot(dest)
	if err != nil {
		return err
	}
	defer func() { _ = root.Close() }()
	writes := map[string][]FileOp{}
	entries, total := base.Files+base.Dirs, base.Bytes
	dirs := map[string]bool{}
	links, relinked := map[string]string{}, false
	for _, op := range d.Ops {
		if err := opPath(op.Path); err != nil {
			return err
		}
		if fi, err := root.Lstat(op.Path); err == nil && fi.Mode()&fs.ModeSymlink != 0 {
			relinked = true
		}
		if !op.Delete {
			entries++
			for dir := path.Dir(op.Path); dir != "." && !dirs[dir]; dir = path.Dir(dir) {
				dirs[dir] = true
				if _, err := root.Lstat(dir); errors.Is(err, fs.ErrNotExist) {
					entries++
				}
			}
			if entries > lim.MaxFiles {
				return &RefusedError{op.Path, "too many entries"}
			}
		}
		if !op.Delete {
			if op.Mode != 0o644 && op.Mode != 0o755 && op.Mode != fs.ModeSymlink {
				return &RefusedError{op.Path, fmt.Sprintf("mode %o", op.Mode)}
			}
			writes[op.Blob] = append(writes[op.Blob], op)
		}
		if err := plainAttributes(root, op); err != nil {
			return err
		}
		if op.Delete {
			if err := removeFile(root, op.Path); err != nil {
				return err
			}
		}
	}
	// A directory a removal emptied is not in the commit's archive.
	for _, op := range d.Ops {
		for dir := path.Dir(op.Path); op.Delete && dir != "."; dir = path.Dir(dir) {
			if root.Remove(dir) != nil {
				break
			}
		}
	}
	// After the removals: a file or a link may take an emptied directory's place.
	for _, op := range d.Ops {
		if !op.Delete {
			if err := removeFile(root, op.Path); err != nil {
				return err
			}
		}
	}
	if len(writes) > 0 {
		if err := d.Blobs(ctx, func(id string, size int64, r io.Reader) error {
			ops := writes[id]
			if len(ops) == 0 {
				return fmt.Errorf("blob %s was not asked for", id)
			}
			delete(writes, id)
			if left := lim.MaxTotal - total; size < 0 || size > lim.MaxFileBytes || size > left/int64(len(ops)) {
				return &RefusedError{ops[0].Path, "archive too large"}
			}
			total += size * int64(len(ops))
			if slices.ContainsFunc(ops, isLink) {
				if size > maxLinkTarget {
					return &RefusedError{ops[0].Path, "symlink with an empty or too long target"}
				}
				target, err := io.ReadAll(io.LimitReader(r, size+1))
				if err != nil {
					return err
				}
				for _, op := range ops {
					if isLink(op) {
						links[op.Path] = string(target)
					}
				}
				if ops = slices.DeleteFunc(ops, isLink); len(ops) == 0 {
					return nil
				}
				r = bytes.NewReader(target)
			}
			if err := writeBlob(root, ops[0], size, r); err != nil {
				return fmt.Errorf("%s: %w", ops[0].Path, err)
			}
			for _, op := range ops[1:] {
				from, err := root.Open(ops[0].Path)
				if err != nil {
					return err
				}
				err = writeBlob(root, op, size, from)
				_ = from.Close()
				if err != nil {
					return fmt.Errorf("%s: %w", op.Path, err)
				}
			}
			return nil
		}); err != nil {
			return err
		}
		if len(writes) > 0 {
			return fmt.Errorf("%d blobs never came", len(writes))
		}
	}
	if len(links) > 0 || relinked {
		if err := applyLinks(root, links); err != nil {
			return err
		}
	}
	for _, op := range d.Ops {
		if err := plainAttributes(root, op); err != nil {
			return err
		}
	}
	return ctx.Err()
}

func isLink(op FileOp) bool { return op.Mode == fs.ModeSymlink }

// applyLinks makes the links (path to target) and checks where every link of
// the tree leads.
func applyLinks(root *os.Root, links map[string]string) error {
	w := &writer{root: root, lim: DefaultLimits} // the caller counted the entries
	for _, p := range slices.Sorted(maps.Keys(links)) {
		if err := w.symlink(p, p, links[p]); err != nil {
			return err
		}
	}
	if len(w.st.SkippedLinks) > 0 {
		return &RefusedError{w.st.SkippedLinks[0], "symlink to an absolute path"}
	}
	return fs.WalkDir(root.FS(), ".", func(p string, e fs.DirEntry, err error) error {
		if err != nil || e.Type() != fs.ModeSymlink {
			return err
		}
		if reason := confinedSymlink(root, p); reason != "" {
			return &RefusedError{p, reason}
		}
		return nil
	})
}

// plainAttributes refuses a .gitattributes file with an archiveAttribute,
// unless it decides only the paths of the ops.
func plainAttributes(root *os.Root, op FileOp) error {
	if path.Base(op.Path) != ".gitattributes" || op.Alone {
		return nil
	}
	data, err := root.ReadFile(op.Path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if m := archiveAttribute.FindSubmatch(data); m != nil {
		return fmt.Errorf("%s changed and has %s, which an archive applies", op.Path, m[1])
	}
	return nil
}

// removeFile removes what is at p (a file or a link), never a directory.
func removeFile(root *os.Root, p string) error {
	fi, err := root.Lstat(p)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if fi.IsDir() {
		return &RefusedError{p, "a directory is where a file goes"}
	}
	return root.Remove(p)
}

func writeBlob(root *os.Root, op FileOp, size int64, r io.Reader) error {
	if dir := path.Dir(op.Path); dir != "." {
		if err := root.MkdirAll(dir, 0o755); err != nil {
			return err
		}
	}
	f, err := root.OpenFile(op.Path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, op.Mode)
	if err != nil {
		return err
	}
	n, err := io.Copy(f, io.LimitReader(r, size+1))
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil && n != size {
		err = fmt.Errorf("wrote %d of %d bytes", n, size)
	}
	if err != nil {
		return err
	}
	return root.Chmod(op.Path, op.Mode) // the umask narrowed OpenFile's mode
}
