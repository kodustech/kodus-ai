// Package tarball brings the repo into the cell without git (S-05): the SHA's
// archive (a gzip tarball, or a zip from Azure Repos) is downloaded through the Git API with the claim's download token,
// extracted by a process with no network that refuses links and paths
// outside the root, and the token is revoked right after, whatever happened.
package tarball

import (
	"archive/tar"
	"compress/gzip"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"strings"
)

type Limits struct {
	// MaxFiles counts every entry, directories included: an archive of
	// empty directories would otherwise exhaust the cell's inodes.
	MaxFiles     int
	MaxTotal     int64 // uncompressed bytes
	MaxFileBytes int64
}

var DefaultLimits = Limits{MaxFiles: 200_000, MaxTotal: 4 << 30, MaxFileBytes: 1 << 30}

// RefusedError names the entry that made the whole extraction fail.
type RefusedError struct {
	Entry  string
	Reason string
}

func (e *RefusedError) Error() string {
	return fmt.Sprintf("tarball: refused %q: %s", e.Entry, e.Reason)
}

type Stats struct {
	Files int
	Dirs  int
	Bytes int64
	// Prefix is the single top-level directory the forge puts every entry
	// under (owner-repo-sha/), stripped on extraction.
	Prefix string
	// SkippedLinks are the first maxSkippedLinks links to an absolute path
	// the archive held, relative to dest: never created, left out.
	SkippedLinks []string
	// Source is where a fetch with a cache got the tree: SourceDownload,
	// SourceCached or SourceDelta ("" for a fetch with none).
	Source string
	// DeltaBase and DeltaFiles are SourceDelta's: the cached commit the tree
	// started from and how many of its paths changed.
	DeltaBase  string
	DeltaFiles int
	// Fallback says why a fetch with a cache downloaded the whole tarball.
	Fallback string
}

// Where a fetch with a cache got the tree (Stats.Source).
const (
	SourceDownload = "download" // the forge's whole tarball
	SourceCached   = "cache"    // the commit's own cached tarball
	SourceDelta    = "delta"    // a cached commit's tarball plus what differs
)

// maxSkippedLinks bounds the links to an absolute path Stats names.
const maxSkippedLinks = 20

// Extract reads a gzip tarball and writes it under dest, which must be an
// empty directory. A symlink is kept only when it resolves inside dest
// (confinedSymlink, S-05). A symlink to an absolute path is never created: it
// is left out and named in Stats.SkippedLinks, since a repository can carry
// one by mistake (a path on a developer's laptop, dangling on every other
// machine) and nothing it points at is the cell's to give. Any other symlink
// that leaves dest, a hard link, a device, a path with "..", an absolute
// path or a .git entry refuses the whole archive and leaves dest empty.
// ExtractFile reads a zip as well, by its leading bytes.
func Extract(r io.Reader, dest string, lim Limits) (Stats, error) {
	return intoRoot(dest, lim, func(w *writer) error { return w.tarGz(r) })
}

// intoRoot runs fill on a writer confined to dest (an empty directory),
// checks every link it made once all entries are on disk, and empties dest
// on any error.
func intoRoot(dest string, lim Limits, fill func(*writer) error) (st Stats, err error) {
	if lim.MaxFiles == 0 {
		lim = DefaultLimits
	}
	entries, err := os.ReadDir(dest)
	if err != nil {
		return st, err
	}
	if len(entries) != 0 {
		return st, errors.New("tarball: destination is not empty")
	}
	root, err := os.OpenRoot(dest)
	if err != nil {
		return st, err
	}
	defer func() { _ = root.Close() }()
	defer func() {
		if err != nil {
			emptyDir(dest)
		}
	}()
	w := &writer{root: root, lim: lim}
	if err := fill(w); err != nil {
		return w.st, err
	}
	// Where a link points is checked once every entry is on disk, since a
	// later entry can be a link it goes through.
	for _, l := range w.links {
		if reason := confinedSymlink(root, l); reason != "" {
			return w.st, &RefusedError{path.Join(w.st.Prefix, l), reason}
		}
	}
	return w.st, nil
}

func (w *writer) tarGz(r io.Reader) error {
	gz, err := gzip.NewReader(r)
	if err != nil {
		return fmt.Errorf("tarball: %w", err)
	}
	tr := tar.NewReader(gz)
	for {
		h, err := tr.Next()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("tarball: %w", err)
		}
		if h.Typeflag == tar.TypeXGlobalHeader {
			continue // GitHub's pax header with the commit id
		}
		rel, err := relativeName(h.Name, &w.st.Prefix)
		if err != nil {
			return err
		}
		switch h.Typeflag {
		case tar.TypeDir:
			err = w.dir(h.Name, rel)
		case tar.TypeReg:
			err = w.file(h.Name, rel, h.Mode&0o111 != 0, h.Size, tr)
		case tar.TypeSymlink:
			err = w.symlink(h.Name, rel, h.Linkname)
		case tar.TypeLink:
			err = &RefusedError{h.Name, "hard link"}
		default:
			err = &RefusedError{h.Name, fmt.Sprintf("entry type %q", h.Typeflag)}
		}
		if err != nil {
			return err
		}
	}
}

// writer puts the entries of one archive, whatever its format, under root
// with the same rules: names already made relative by the caller, counted
// against Limits, links recorded for the check after the last entry.
type writer struct {
	root  *os.Root
	lim   Limits
	st    Stats
	links []string
	made  int // directories created, named by an entry or only by a path
}

func (w *writer) count(name string) error {
	if w.st.Files+w.made >= w.lim.MaxFiles {
		return &RefusedError{name, "too many entries"}
	}
	return nil
}

func (w *writer) dir(name, rel string) error {
	if rel == "" {
		return nil // the top-level directory itself
	}
	if err := w.count(name); err != nil {
		return err
	}
	if err := w.mkdirAll(name, rel); err != nil {
		return err
	}
	w.st.Dirs++
	return nil
}

// file writes r to rel. declared is the size the archive's header gives;
// the bytes actually read are counted too, so an entry that inflates past
// its header (a zip bomb) stops at the limit, never past it.
func (w *writer) file(name, rel string, exec bool, declared int64, r io.Reader) error {
	if rel == "" {
		return &RefusedError{name, "file at the archive root"}
	}
	if err := w.count(name); err != nil {
		return err
	}
	w.st.Files++
	allowed := min(w.lim.MaxFileBytes, w.lim.MaxTotal-w.st.Bytes)
	if declared < 0 || declared > allowed {
		return &RefusedError{name, "archive too large"}
	}
	if dir := path.Dir(rel); dir != "." {
		if err := w.mkdirAll(name, dir); err != nil {
			return err
		}
	}
	// Executable bit kept, setuid, setgid and sticky never.
	mode := fs.FileMode(0o644)
	if exec {
		mode = 0o755
	}
	f, err := w.root.OpenFile(rel, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return fmt.Errorf("tarball: %s: %w", rel, err)
	}
	n, err := io.Copy(f, io.LimitReader(r, allowed+1))
	cerr := f.Close()
	if err != nil {
		return err
	}
	if cerr != nil {
		return cerr
	}
	if n > allowed {
		return &RefusedError{name, "archive too large"}
	}
	w.st.Bytes += n
	return nil
}

// symlink makes rel a link to target. Repos keep links inside themselves
// (packages/prisma/.env -> ../../.env); where it points is checked once
// every entry is on disk (intoRoot).
func (w *writer) symlink(name, rel, target string) error {
	if rel == "" {
		return &RefusedError{name, "symlink at the archive root"}
	}
	if err := w.count(name); err != nil {
		return err
	}
	switch {
	case target == "" || len(target) > maxLinkTarget:
		return &RefusedError{name, "symlink with an empty or too long target"}
	case strings.ContainsRune(target, 0) || strings.Contains(target, `\`):
		return &RefusedError{name, "symlink target with NUL or backslash"}
	case strings.HasPrefix(target, "/"):
		// Never created: nothing outside dest is reachable through it,
		// and an entry the archive puts at the same path later is an
		// ordinary file or directory inside dest.
		if len(w.st.SkippedLinks) < maxSkippedLinks {
			w.st.SkippedLinks = append(w.st.SkippedLinks, rel)
		}
		return nil
	}
	if dir := path.Dir(rel); dir != "." {
		if err := w.mkdirAll(name, dir); err != nil {
			return err
		}
	}
	if err := w.root.Symlink(target, rel); err != nil {
		return fmt.Errorf("tarball: %s: %w", rel, err)
	}
	w.st.Files++
	w.links = append(w.links, rel)
	return nil
}

// maxLinkTarget bounds a symlink's target; a forge never needs more.
const maxLinkTarget = 1024

// maxLinkHops bounds how many links one resolution follows (a cycle).
const maxLinkHops = 40

// confinedSymlink resolves the link at rel the way the kernel would, but
// one component at a time on disk and never above the root: every link on
// the way is followed by its own target, so a chain (a/b/z -> ../../k and
// a/b/q -> z/../../../x) that reads as inside but lands outside is caught.
// A component that does not exist is taken as written: the link may point
// at a file the app creates (an .env the repo leaves out). It also refuses
// a link to the root or to a directory that holds the link, a cycle for any
// tool that walks the tree. "" means the link stays inside.
func confinedSymlink(root *os.Root, rel string) string {
	target, err := root.Readlink(rel)
	if err != nil {
		return "symlink unreadable"
	}
	var cur []string
	if d := path.Dir(rel); d != "." {
		cur = strings.Split(d, "/")
	}
	queue := strings.Split(target, "/")
	hops := 0
	for len(queue) > 0 {
		c := queue[0]
		queue = queue[1:]
		switch c {
		case "", ".":
			continue
		case "..":
			if len(cur) == 0 {
				return "symlink to a path outside the root"
			}
			cur = cur[:len(cur)-1]
			continue
		}
		if strings.EqualFold(c, ".git") {
			return "symlink into .git"
		}
		next := append(append([]string{}, cur...), c)
		// Every name in cur is a real directory (links were expanded, not
		// appended), so Lstat never follows a link on the way.
		fi, err := root.Lstat(strings.Join(next, "/"))
		if err != nil {
			cur = next
			continue
		}
		if fi.Mode()&fs.ModeSymlink == 0 {
			cur = next
			continue
		}
		if hops++; hops > maxLinkHops {
			return "symlink cycle"
		}
		t, err := root.Readlink(strings.Join(next, "/"))
		if err != nil || strings.HasPrefix(t, "/") {
			return "symlink through a link to an absolute path"
		}
		queue = append(strings.Split(t, "/"), queue...)
	}
	resolved := strings.Join(cur, "/")
	if resolved == "" || strings.HasPrefix(rel, resolved+"/") {
		return "symlink to a directory that holds it"
	}
	return ""
}

// relativeName strips the single top-level prefix and refuses any name that
// could land outside the root.
func relativeName(name string, prefix *string) (string, error) {
	clean, err := cleanName(name)
	if err != nil {
		return "", err
	}
	top, rest, _ := strings.Cut(clean, "/")
	if *prefix == "" {
		*prefix = top
	} else if top != *prefix {
		return "", &RefusedError{name, "more than one top-level directory"}
	}
	return rest, nil
}

// cleanName refuses any name that could land outside the root, a .git
// entry or a non-canonical one, and returns it without its trailing slash.
func cleanName(name string) (string, error) {
	switch {
	case name == "":
		return "", &RefusedError{name, "empty name"}
	case strings.ContainsRune(name, 0):
		return "", &RefusedError{name, "NUL in name"}
	case strings.Contains(name, `\`):
		return "", &RefusedError{name, "backslash in name"}
	case strings.HasPrefix(name, "/"):
		return "", &RefusedError{name, "absolute path"}
	}
	parts := strings.Split(strings.TrimSuffix(name, "/"), "/")
	for _, p := range parts {
		if p == ".." {
			return "", &RefusedError{name, "path outside the root"}
		}
		// Case-insensitive: on a case-insensitive filesystem (macOS, a
		// mounted volume) .GIT is the same directory as .git.
		if strings.EqualFold(p, ".git") {
			return "", &RefusedError{name, ".git entry (hooks, config)"}
		}
	}
	clean := path.Clean(name)
	if clean == "." || clean != strings.TrimSuffix(name, "/") {
		return "", &RefusedError{name, "non-canonical path"}
	}
	return clean, nil
}

// mkdirAll makes rel and the parents it implies. Every directory it
// creates counts toward MaxFiles, whether an entry named it or only its
// path did; one that already exists costs nothing.
func (w *writer) mkdirAll(name, rel string) error {
	root := w.root
	cur := ""
	for _, p := range strings.Split(rel, "/") {
		cur = path.Join(cur, p)
		fi, err := root.Lstat(cur)
		if errors.Is(err, fs.ErrNotExist) {
			if err := w.count(name); err != nil {
				return err
			}
			if err = root.Mkdir(cur, 0o755); err == nil {
				w.made++
				continue
			}
			if !errors.Is(err, fs.ErrExist) {
				return err
			}
			fi, err = root.Lstat(cur) // made by someone else meanwhile
		}
		if err != nil {
			return err
		}
		if !fi.IsDir() {
			return &RefusedError{rel, "a file is in the way of a directory"}
		}
	}
	return nil
}

func emptyDir(dir string) {
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		_ = os.RemoveAll(dir + string(os.PathSeparator) + e.Name())
	}
}
