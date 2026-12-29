// Package source answers claim.source (feature claimSource): it lists, reads
// and searches the checkout a claim booted from, so the planner reads the
// repository on the machine and not over the Git platform's API.
//
// The checkout is the customer's code and a service may bind it: any name in
// it may be a symlink, a FIFO or a file of any size. Every open resolves
// inside the checkout (os.Root), nothing but a regular file is read, and each
// answer is bounded.
package source

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

const (
	// grepReaders are the files one search reads at a time: the machine is the app's too.
	grepReaders = 4
	// grepFileBytes is the most of one file a search reads: a longer one is generated or data, and is left out.
	grepFileBytes = 1 << 20
)

// installed are the directories an install writes into a bound checkout, and Git's own: never the repository's code.
var installed = map[string]bool{".git": true, "node_modules": true, ".venv": true, ".pnpm-store": true}

// notSearched are the directories a search leaves out beside those: built or vendored trees.
var notSearched = map[string]bool{"vendor": true, "dist": true, "build": true, ".next": true, "coverage": true, "target": true, "__pycache__": true}

// Tree is one page of the regular files of the checkout, in one fixed order.
// Truncated: the listing is not whole, past its most paths or beside a
// directory that could not be read.
func Tree(ctx context.Context, checkout string, offset int) (protocol.StepResultBodySource, error) {
	out := protocol.StepResultBodySource{Paths: []string{}}
	at, size, over := 0, 0, false
	unread, err := walk(ctx, checkout, "", func(string) bool { return false }, func(name string) error {
		if at++; at <= offset {
			return nil
		}
		n := jsonBytes(name) + 1
		if len(out.Paths) == protocol.MaxClaimSourceTreePage || size+n > protocol.MaxClaimSourceAnswerBytes {
			next := int64(at - 1)
			out.Next = &next
			return fs.SkipAll
		}
		if at > protocol.MaxClaimSourceTreePaths {
			over = true
			return fs.SkipAll
		}
		size += n
		out.Paths = append(out.Paths, name)
		return nil
	})
	if partial := over || unread; partial {
		out.Truncated = &partial
	}
	return out, err
}

// Files reads each path, at most maxBytes of it. The answer stops before the
// file that does not fit; the first always goes, so the caller always
// advances: one past the bound alone is cut. A text that was cut says so, and
// so does, with no text, a file that is there and could not be read. clean
// hides the values the cell holds before the text is measured.
func Files(checkout string, paths []string, maxBytes int64, clean func(string) string) (protocol.StepResultBodySource, error) {
	out := protocol.StepResultBodySource{Files: []protocol.StepResultBodySourceFilesItem{}}
	root, err := os.OpenRoot(checkout)
	if err != nil {
		return out, err
	}
	defer func() { _ = root.Close() }()
	size := 0
	for _, name := range paths {
		item := protocol.StepResultBodySourceFilesItem{Path: name}
		raw, cut, got := read(root, name, maxBytes)
		if got == isText {
			text := clean(string(raw))
			// The frame bounds the text too: a mask is longer than what it hides, and an escape than its character.
			for len(text) > int(maxBytes) || jsonBytes(text) > protocol.MaxClaimSourceAnswerBytes {
				text, cut = firstRunes(text, min(int(maxBytes), len(text)*4/5)), true
			}
			item.Text = &text
		}
		if cut || got == unreadable {
			yes := true
			item.Cut = &yes
		}
		n := jsonBytes(item) + 1
		if len(out.Files) > 0 && size+n > protocol.MaxClaimSourceAnswerBytes {
			break
		}
		size += n
		out.Files = append(out.Files, item)
	}
	return out, nil
}

// Grep names the files under dir that hold text, a literal. It stops at the
// most files one answer names or at budget, and says so, as when it could not
// read a directory or a file.
func Grep(ctx context.Context, checkout, dir, text string, ignoreCase bool, budget time.Duration) (protocol.StepResultBodySource, error) {
	out := protocol.StepResultBodySource{Paths: []string{}}
	root, err := os.OpenRoot(checkout)
	if err != nil {
		return out, err
	}
	defer func() { _ = root.Close() }()
	ctx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()

	needle := []byte(text)
	if ignoreCase {
		needle = bytes.ToLower(needle)
	}
	names := make(chan string, 256)
	var (
		mu      sync.Mutex
		wg      sync.WaitGroup
		scanned atomic.Int64
		full    bool
		missed  atomic.Bool
	)
	for range grepReaders {
		wg.Go(func() {
			for name := range names {
				raw, cut, got := read(root, name, grepFileBytes)
				if ctx.Err() != nil {
					continue // past the budget: drain what the walk already named
				}
				scanned.Add(1)
				if got == unreadable {
					missed.Store(true)
				}
				if got != isText || cut {
					continue
				}
				if ignoreCase {
					raw = bytes.ToLower(raw)
				}
				if !bytes.Contains(raw, needle) {
					continue
				}
				mu.Lock()
				if len(out.Paths) < protocol.MaxClaimSourceMatches {
					out.Paths = append(out.Paths, name)
				} else {
					full = true
					cancel()
				}
				mu.Unlock()
			}
		})
	}
	unread, walked := walk(ctx, checkout, dir, func(d string) bool { return notSearched[d] }, func(name string) error {
		select {
		case names <- name:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	})
	close(names)
	wg.Wait()
	stopped := full || unread || missed.Load() || ctx.Err() != nil
	if walked != nil && !stopped {
		return out, walked
	}
	slices.Sort(out.Paths)
	// 2,000 long paths may pass the frame: the last ones go, and the answer says it is not whole.
	for size := jsonBytes(out.Paths); size > protocol.MaxClaimSourceAnswerBytes; size = jsonBytes(out.Paths) {
		out.Paths, stopped = out.Paths[:len(out.Paths)/2], true
	}
	n := scanned.Load()
	out.Scanned = &n
	if stopped {
		out.Truncated = &stopped
	}
	return out, nil
}

// walk calls visit with each regular file under dir, by its path from the
// checkout, in lexical order. It follows no symlink, and leaves out the
// directories an install writes and those skip names. unread: a directory that
// is there could not be read.
func walk(ctx context.Context, checkout, dir string, skip func(name string) bool, visit func(name string) error) (unread bool, err error) {
	root, err := os.OpenRoot(checkout)
	if err != nil {
		return false, err
	}
	defer func() { _ = root.Close() }()
	start := "."
	if dir != "" {
		start = dir
	}
	err = fs.WalkDir(root.FS(), start, func(name string, d fs.DirEntry, err error) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err != nil {
			// One that went away while the application runs is no file of the commit.
			unread = unread || !errors.Is(err, fs.ErrNotExist)
			if d != nil && d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if d.IsDir() {
			if name != start && (installed[d.Name()] || skip(d.Name())) {
				return fs.SkipDir
			}
			return nil
		}
		if !d.Type().IsRegular() || len(name) > 1024 || !utf8.ValidString(name) {
			return nil
		}
		return visit(name)
	})
	if errors.Is(err, fs.ErrNotExist) {
		return unread, nil // a directory the caller named and the checkout does not have holds nothing
	}
	return unread, err
}

// found is what read came to.
type found int

const (
	notText    found = iota // no such regular file, or not text
	isText                  // raw is its text
	unreadable              // it is there and the cell could not read it
)

// read is at most limit bytes of the regular text file name; cut says there was more.
func read(root *os.Root, name string, limit int64) (raw []byte, cut bool, got found) {
	if !filepath.IsLocal(name) || path.Clean(name) != name {
		return nil, false, notText
	}
	// O_NONBLOCK: a FIFO is opened without waiting for a writer, then refused with anything that is not a regular file.
	f, err := root.OpenFile(name, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if errors.Is(err, fs.ErrPermission) {
		return nil, false, unreadable
	}
	if err != nil {
		return nil, false, notText
	}
	defer func() { _ = f.Close() }()
	if info, err := f.Stat(); err != nil || !info.Mode().IsRegular() {
		return nil, false, notText
	}
	raw, err = io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil {
		return nil, false, unreadable
	}
	if bytes.IndexByte(raw, 0) >= 0 {
		return nil, false, notText
	}
	if int64(len(raw)) > limit {
		return []byte(firstRunes(string(raw), int(limit))), true, isText
	}
	return raw, false, isText
}

// firstRunes is the longest prefix of at most n bytes that ends on a whole character.
func firstRunes(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}

// jsonBytes is what v takes in a frame, at most: the frame's encoder escapes less.
func jsonBytes(v any) int {
	b, err := json.Marshal(v)
	if err != nil {
		return protocol.MaxClaimSourceAnswerBytes + 1
	}
	return len(b)
}

// Under is dir as the walk takes it: "" for the whole checkout.
func Under(dir *string) string {
	if dir == nil {
		return ""
	}
	return strings.TrimSuffix(path.Clean(*dir), "/")
}
