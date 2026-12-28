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
var installed = map[string]bool{".git": true, "node_modules": true}

// notSearched are the directories a search leaves out beside those: built or vendored trees.
var notSearched = map[string]bool{"vendor": true, "dist": true, "build": true, ".next": true, "coverage": true, "target": true, "__pycache__": true}

// Tree is one page of the regular files of the checkout, in one fixed order.
func Tree(ctx context.Context, checkout string, offset int) (protocol.StepResultBodySource, error) {
	out := protocol.StepResultBodySource{Paths: []string{}}
	at, size := 0, 0
	_, err := walk(ctx, checkout, "", func(string) bool { return false }, func(name string) error {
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
			return fs.SkipAll
		}
		size += n
		out.Paths = append(out.Paths, name)
		return nil
	})
	return out, err
}

// Files reads each path, at most maxBytes of it. The answer stops before the
// file that does not fit; the first always goes, so the caller always
// advances: one past the bound alone is cut. clean hides the values the cell
// holds before the text is measured.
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
		if raw, _, ok := read(root, name, maxBytes); ok {
			text := clean(string(raw))
			// The frame bounds the text too: a mask is longer than what it hides, and an escape than its character.
			for len(text) > int(maxBytes) || jsonBytes(text) > protocol.MaxClaimSourceAnswerBytes {
				text = firstRunes(text, min(int(maxBytes), len(text)*4/5))
			}
			item.Text = &text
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
// read a directory.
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
	)
	for range grepReaders {
		wg.Go(func() {
			for name := range names {
				raw, cut, ok := read(root, name, grepFileBytes)
				if ctx.Err() != nil {
					continue // past the budget: drain what the walk already named
				}
				scanned.Add(1)
				if !ok || cut {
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
	stopped := full || unread || ctx.Err() != nil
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

// read is at most limit bytes of the regular text file name; cut says there was more. Not ok: no such file, or not text.
func read(root *os.Root, name string, limit int64) (raw []byte, cut, ok bool) {
	if !filepath.IsLocal(name) || path.Clean(name) != name {
		return nil, false, false
	}
	// O_NONBLOCK: a FIFO is opened without waiting for a writer, then refused with anything that is not a regular file.
	f, err := root.OpenFile(name, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, false, false
	}
	defer func() { _ = f.Close() }()
	if info, err := f.Stat(); err != nil || !info.Mode().IsRegular() {
		return nil, false, false
	}
	raw, err = io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil || bytes.IndexByte(raw, 0) >= 0 {
		return nil, false, false
	}
	if int64(len(raw)) > limit {
		return []byte(firstRunes(string(raw), int(limit))), true, true
	}
	return raw, false, true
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
