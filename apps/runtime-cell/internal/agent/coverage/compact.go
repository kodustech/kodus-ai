package coverage

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/exercised"
)

// A Node process writes its whole V8 coverage (every script it loaded, a
// source map cache entry for each transpiled one) each time it exits or
// flushes. An app of many processes, a Firebase emulator that spawns and
// recycles a worker per function, writes that many files of megabytes each
// into the claim's directory, and nothing took them out: the mount filled
// (ENOSPC in the services, coverage lost) and the reader's bounds
// (exercised.MaxCoverageFiles, MaxCoverageBytes) ended the answer as
// coverage_too_large. Compact folds the files of finished processes into
// one, so what the directory holds grows with the app's scripts, not with
// its process count.

// What one compaction reads at most, and the longest it keeps one file.
const (
	maxCompactFiles = 64
	maxCompactBytes = 256 << 20
	maxPasses       = 32
)

// compactMu serializes compactions and the reads of a count: one at a time
// on the cell, so a count never reads a directory half merged and a sweep
// never takes the cores of every claim at once.
var compactMu sync.Mutex

// CompactStats says what one compaction did.
type CompactStats struct {
	// Merged: coverage files folded into the merged one and removed. Kept:
	// the ones it left (still being written, no start marker, younger than
	// minAge, a script it could not fold). BytesBefore and BytesAfter are
	// those of the files it read and of the one it wrote.
	Merged, Kept            int
	BytesBefore, BytesAfter int64
	// Why counts, for the last pass, the files it kept by reason.
	Why KeptWhy
}

// KeptWhy is why a pass left coverage files as written: no start marker for
// the pid, younger than minAge (or dated in the future), past the pass's
// bounds, unreadable, not plain V8 coverage (or half written), a script of
// another length or source map than the ones already folded, or a later
// flush (a script without its top-level function, so of no known length)
// with no whole script of its URL to take the length from.
type KeptWhy struct {
	NoStart, Young, Bound, Unreadable, Unparsed, Conflict, Partial int
}

// interval is [a, b) in UTF-16 units of a script.
type interval struct{ a, b int }

// scriptAcc is one script of the merged file: the units that ran in any
// file folded so far.
type scriptAcc struct {
	size int
	ran  []interval
	smc  json.RawMessage // the source map cache entry; nil: none
	// partial: read from a later flush, which lists no top-level function,
	// so size is only a bound (its widest range); it joins a script of the
	// same URL and source map whose length a whole flush gave, never alone.
	partial bool
}

// Compact folds the coverage files of dir written by a process the preload
// started (its pid has a start marker) and older than minAge into one,
// coverage-<pid>-merged.json, and removes them. The reader unions the
// files (each character counts when it ran in one of them: exercised
// measure.go), so the merged file keeps, per script, the characters that
// ran, as its blocks, with the source map cache entry the script's file
// carried; scripts of the same URL and length are one. A file it cannot
// fold safely stays as written: one that does not parse (a process writing
// it now), a script of another length or source map under the same URL,
// coverage no V8 writes (the reader fails closed on it). The start markers
// stay: a process still alive writes under its pid again. Written to a
// temporary name and renamed in, so the reader sees every file or the
// merged one, and both give the same count.
func Compact(ctx context.Context, dir string, minAge time.Duration) (CompactStats, error) {
	compactMu.Lock()
	defer compactMu.Unlock()
	return compact(ctx, dir, minAge)
}

// errBusy: another compaction or a count holds compactMu.
var errBusy = errors.New("coverage: another compaction or count is running")

// tryCompact is Compact that gives up, with errBusy, rather than wait for a
// count mapping the directory (up to MaxMeasure).
func tryCompact(ctx context.Context, dir string, minAge time.Duration) (CompactStats, error) {
	if !compactMu.TryLock() {
		return CompactStats{}, errBusy
	}
	defer compactMu.Unlock()
	return compact(ctx, dir, minAge)
}

// compact runs passes of at most maxCompactFiles files each until one has
// nothing left over, so a directory of any number of files ends as one.
func compact(ctx context.Context, dir string, minAge time.Duration) (CompactStats, error) {
	var total CompactStats
	for range maxPasses {
		st, full, err := compactPass(ctx, dir, minAge)
		total.Merged += st.Merged
		total.BytesBefore += st.BytesBefore
		total.Kept, total.BytesAfter, total.Why = st.Kept, max(total.BytesAfter, st.BytesAfter), st.Why
		if err != nil || !full {
			return total, err
		}
	}
	return total, nil
}

// compactPass is one pass; full says it stopped at its file bound.
func compactPass(ctx context.Context, dir string, minAge time.Duration) (st CompactStats, full bool, err error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return st, false, nil
		}
		return st, false, fmt.Errorf("coverage: compact: %w", err)
	}
	starts := map[string]bool{}
	var names []string
	for _, e := range entries {
		switch {
		case !e.Type().IsRegular():
		case strings.HasPrefix(e.Name(), exercised.StartMarkerPrefix):
			if pid := pidOf(e.Name(), exercised.StartMarkerPrefix); pid != "" {
				starts[pid] = true
			}
		case strings.HasPrefix(e.Name(), "coverage-") && strings.HasSuffix(e.Name(), ".json"):
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)
	now := time.Now()
	acc := map[string]*scriptAcc{} // by script URL
	var folded []string
	type pending struct {
		name  string
		local map[string]*scriptAcc
		size  int64
	}
	var later []pending // files with a later flush's scripts
	var read int64
	for _, n := range names {
		if err := ctx.Err(); err != nil {
			return CompactStats{Kept: len(names)}, false, err
		}
		if !starts[pidOf(n, "coverage-")] {
			st.Kept++
			st.Why.NoStart++
			continue
		}
		if len(folded) >= maxCompactFiles || read >= maxCompactBytes {
			st.Kept++
			st.Why.Bound++
			continue
		}
		if info, err := os.Lstat(filepath.Join(dir, n)); err != nil || now.Sub(info.ModTime()) < minAge {
			st.Kept++
			st.Why.Young++
			continue
		}
		raw, err := exercised.ReadBounded(filepath.Join(dir, n), maxCompactBytes)
		if err != nil {
			st.Kept++
			st.Why.Unreadable++
			continue
		}
		local, ok, partial := scriptsOf(raw)
		if !ok {
			st.Kept++
			st.Why.Unparsed++
			continue
		}
		if partial {
			// After every whole file: its scripts take their length from one.
			later = append(later, pending{n, local, int64(len(raw))})
			continue
		}
		if !fits(acc, local) {
			st.Kept++
			st.Why.Conflict++
			continue
		}
		fold(acc, local)
		folded = append(folded, n)
		read += int64(len(raw))
	}
	for _, l := range later {
		if !fits(acc, l.local) {
			st.Kept++
			st.Why.Partial++
			continue
		}
		fold(acc, l.local)
		folded = append(folded, l.name)
		read += l.size
	}
	if len(folded) < 2 {
		st.Kept += len(folded)
		return st, false, nil
	}
	// Never a name that holds a file this pass did not fold: its coverage
	// is in no other file.
	var target string
	for seq := 0; ; seq++ {
		target = "coverage-" + pidOf(folded[0], "coverage-") + "-merged"
		if seq > 0 {
			target += "-" + strconv.Itoa(seq)
		}
		target += ".json"
		if _, err := os.Lstat(filepath.Join(dir, target)); err != nil || slices.Contains(folded, target) {
			break
		}
	}
	for _, n := range folded {
		if !isMerged(n) { // an earlier merge is not a file the Run wrote
			st.Merged++
			if info, _ := os.Lstat(filepath.Join(dir, n)); info != nil {
				st.BytesBefore += info.Size()
			}
		}
	}
	written, err := writeMerged(dir, target, acc)
	if err != nil && errors.Is(err, syscall.ENOSPC) {
		// The mount is full of the very files being folded, so the merge
		// has no room to be written beside them. acc holds all of their
		// coverage in memory: free the inputs first, then write.
		if rerr := removeFolded(dir, folded, ""); rerr != nil {
			return st, false, rerr
		}
		if written, err = writeMerged(dir, target, acc); err != nil {
			// The inputs are gone and the merge did not fit: their
			// coverage is lost, and the caller must say so.
			return CompactStats{}, false, fmt.Errorf("%w: %w", ErrLost, err)
		}
		st.BytesAfter = written
		return st, len(folded) >= maxCompactFiles, nil
	}
	if err != nil {
		return CompactStats{Kept: len(names)}, false, err
	}
	st.BytesAfter = written
	if err := removeFolded(dir, folded, target); err != nil {
		return st, false, err
	}
	return st, len(folded) >= maxCompactFiles, nil
}

// ErrLost is a compaction that removed the files it folded and could not write the
// merge: their coverage is gone.
var ErrLost = errors.New("coverage: compact: lost coverage, no room for the merge")

// removeFolded removes the folded files except keep (replaced by a rename).
func removeFolded(dir string, folded []string, keep string) error {
	for _, n := range folded {
		if n == keep {
			continue
		}
		if err := os.Remove(filepath.Join(dir, n)); err != nil && !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("coverage: compact: %w", err)
		}
	}
	return nil
}

// writeRaw writes the merge to its temporary file; a test replaces it to
// make the directory full.
var writeRaw = func(f *os.File, raw []byte) error { _, err := f.Write(raw); return err }

// isMerged: a file a compaction wrote.
func isMerged(name string) bool {
	return strings.HasPrefix(name, "coverage-") && strings.Contains(name, "-merged")
}

// pidOf is the pid a coverage file or start marker name carries after
// prefix (the digits up to the next '-' or '.').
func pidOf(name, prefix string) string {
	rest := strings.TrimPrefix(name, prefix)
	if end := strings.IndexAny(rest, "-."); end >= 0 {
		rest = rest[:end]
	}
	if rest == "" || strings.Trim(rest, "0123456789") != "" {
		return ""
	}
	return rest
}

// scriptsOf reads one coverage file as the scripts it ran, by URL; ok is
// false for anything that is not plain V8 coverage the merge reproduces.
// partial: a script lists no top-level function (a process's later flush,
// exercised fitsTheScript), so its widest range is not its length. The
// merge writes each script with a top-level range, so such a script folds
// only into a whole one of the same URL and source map that is at least as
// long (the process's first flush, which ran its top level), and keeps that
// length; with none, the file stays as written. Each flush of a built app
// carries its whole source map cache (11.7 MB on kodus-ai's API), so later
// flushes left as written would pass the reader's byte bound in a few counts.
func scriptsOf(raw []byte) (out map[string]*scriptAcc, ok, partial bool) {
	var f struct {
		Result         []exercised.Script         `json:"result"`
		SourceMapCache map[string]json.RawMessage `json:"source-map-cache"`
	}
	if err := json.Unmarshal(raw, &f); err != nil {
		return nil, false, false
	}
	out = map[string]*scriptAcc{}
	var scratch []bool
	for _, s := range f.Result {
		size, err := exercised.ScriptSize(s.Functions)
		if err != nil {
			return nil, false, false // coverage no V8 writes
		}
		if size > exercised.MaxScriptUnits {
			continue // the reader paints none of it
		}
		if !readable(s.URL, f.SourceMapCache) {
			continue // the reader reads none of it (node:internal and friends)
		}
		later := len(s.Functions) > 0 && !exercised.HasTopLevel(s.Functions, size)
		smc, err := compactEntry(f.SourceMapCache[s.URL])
		if err != nil {
			return nil, false, false
		}
		if prev := out[s.URL]; prev != nil && (later || prev.partial || prev.size != size || !bytes.Equal(prev.smc, smc)) {
			return nil, false, false
		}
		ran := ranOf(s.Functions, size, &scratch)
		if prev := out[s.URL]; prev != nil {
			prev.ran = union(prev.ran, ran)
			continue
		}
		out[s.URL] = &scriptAcc{size: size, ran: ran, smc: smc, partial: later}
		partial = partial || later
	}
	return out, true, partial
}

// compactEntry is a source map cache entry without insignificant spaces,
// and nothing escaped: as writeMerged writes it, so the entry of a merged
// file and the one of the file Node wrote compare equal as bytes. nil stays
// nil (no entry).
func compactEntry(raw json.RawMessage) (json.RawMessage, error) {
	if raw == nil {
		return nil, nil
	}
	var out bytes.Buffer
	if err := json.Compact(&out, raw); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}

// readable: the reader may read the script, a file: or schemeless URL or
// one with a source map (exercised relevant and noteOpaque). Node's own
// scripts (node:internal/...) come from its startup snapshot and never list
// a top-level function, so keeping them would leave every file of a
// process unfolded as a later flush.
func readable(scriptURL string, smc map[string]json.RawMessage) bool {
	if _, has := smc[scriptURL]; has {
		return true
	}
	u, err := url.Parse(scriptURL)
	return err != nil || u.Scheme == "" || u.Scheme == "file"
}

// fits: every script of local can join acc, the same length and the same
// source map cache entry as the one already there.
func fits(acc, local map[string]*scriptAcc) bool {
	for url, s := range local {
		prev := acc[url]
		switch {
		case s.partial && (prev == nil || s.size > prev.size || !bytes.Equal(prev.smc, s.smc)):
			return false // a later flush with no whole script of its length
		case !s.partial && prev != nil && (prev.size != s.size || !bytes.Equal(prev.smc, s.smc)):
			return false
		}
	}
	return true
}

// fold adds local's scripts to acc (fits said they join it): a later
// flush's script keeps the whole one's length.
func fold(acc, local map[string]*scriptAcc) {
	for url, s := range local {
		if prev := acc[url]; prev != nil {
			prev.ran = union(prev.ran, s.ran)
			continue
		}
		acc[url] = s
	}
}

// ranOf is the units of a script of size that its innermost range says ran:
// wider ranges first, narrower ones over them (exercised paintScript), as
// intervals.
func ranOf(functions []exercised.Function, size int, scratch *[]bool) []interval {
	var rs []exercised.Range
	anyRan := false
	for _, fn := range functions {
		for _, r := range fn.Ranges {
			rs = append(rs, r)
			anyRan = anyRan || r.Count > 0
		}
	}
	if !anyRan {
		return nil
	}
	sort.SliceStable(rs, func(a, b int) bool { return rs[a].End-rs[a].Start > rs[b].End-rs[b].Start })
	if cap(*scratch) < size {
		*scratch = make([]bool, size)
	}
	counted := (*scratch)[:size]
	clear(counted)
	for _, r := range rs {
		ran := r.Count > 0
		for at := r.Start; at < r.End; at++ {
			counted[at] = ran
		}
	}
	var out []interval
	for at := 0; at < size; at++ {
		if !counted[at] {
			continue
		}
		start := at
		for at < size && counted[at] {
			at++
		}
		out = append(out, interval{start, at})
	}
	return out
}

// union is the intervals of a and b as one sorted list of disjoint ones.
func union(a, b []interval) []interval {
	all := append(append([]interval(nil), a...), b...)
	sort.Slice(all, func(i, j int) bool { return all[i].a < all[j].a })
	var out []interval
	for _, iv := range all {
		if n := len(out); n > 0 && iv.a <= out[n-1].b {
			out[n-1].b = max(out[n-1].b, iv.b)
			continue
		}
		out = append(out, iv)
	}
	return out
}

// writeMerged writes acc as one coverage file at dir/target and returns its
// size: each script as one function whose own range is the whole script, not
// run, with a block for each stretch that ran.
func writeMerged(dir, target string, acc map[string]*scriptAcc) (int64, error) {
	urls := make([]string, 0, len(acc))
	for u := range acc {
		urls = append(urls, u)
	}
	sort.Strings(urls)
	result := make([]exercised.Script, 0, len(urls))
	smc := map[string]json.RawMessage{}
	for _, u := range urls {
		s := acc[u]
		ranges := []exercised.Range{{Start: 0, End: s.size, Count: 0}}
		for _, iv := range s.ran {
			ranges = append(ranges, exercised.Range{Start: iv.a, End: iv.b, Count: 1})
		}
		result = append(result, exercised.Script{URL: u, Functions: []exercised.Function{{Ranges: ranges}}})
		if s.smc != nil {
			smc[u] = s.smc
		}
	}
	// Not json.Marshal: it escapes & < > inside each map entry, and the next
	// compaction compares that entry, as bytes, with the one of a later flush
	// Node wrote unescaped (scriptsOf compacts both the same way).
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(struct {
		Result         []exercised.Script         `json:"result"`
		SourceMapCache map[string]json.RawMessage `json:"source-map-cache"`
	}{result, smc}); err != nil {
		return 0, fmt.Errorf("coverage: compact: %w", err)
	}
	raw := bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
	tmp, err := os.CreateTemp(dir, ".merge-*")
	if err != nil {
		return 0, fmt.Errorf("coverage: compact: %w", err)
	}
	defer func() { _ = os.Remove(tmp.Name()) }() // gone once renamed in
	err = writeRaw(tmp, raw)
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Rename(tmp.Name(), filepath.Join(dir, target))
	}
	if err != nil {
		return 0, fmt.Errorf("coverage: compact: %w", err)
	}
	return int64(len(raw)), nil
}
