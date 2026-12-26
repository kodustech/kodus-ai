package coverage

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/exercised"
)

// What a sweep does to a claim's coverage directory.
const (
	// SweepEvery is how often the agent sweeps every instrumented claim.
	SweepEvery = 2 * time.Second
	// SweepFiles: a directory with this many coverage files is compacted.
	SweepFiles = 8
	// compactAbove: or one a quarter full.
	compactAbove = 0.25
	// nearlyFull: the fraction of the mount used at which a sweep says so.
	nearlyFull = 0.75
	// A mount with less than freeBytesMin or freeInodesMin left is full: the
	// next process to exit gets ENOSPC.
	freeBytesMin  = 1 << 20
	freeInodesMin = 16
)

// settleAge is how old a file is before a sweep folds it: a process writes
// its file in one call, but a reader of a half written one skips it.
var settleAge = 2 * time.Second

// Fill is a coverage directory's bytes used and in all, and its inodes
// free.
type Fill struct {
	Used, Total, FreeInodes uint64
}

// fillOf reads a directory's Fill (statfs); a test replaces it.
var fillOf = fill

// dirState is what a sweep keeps of one claim's directory: whether it said
// the mount was nearly full, full or that a write failed (each once), the
// files it already checked, and whether the claim was released.
type dirState struct {
	warned, full, released bool
	// pressured: a sweep saw the mount at nearlyFull or fuller (or out of
	// bytes or inodes) at some point. Only then can a write have failed for
	// lack of space; it never goes back.
	pressured bool
	seen      map[string]bool
	// compactErr: the compaction failure last logged, so a failure that
	// persists is said once, not every sweep.
	compactErr string
	// idle: the reason a compaction of a full directory folded nothing, as
	// last logged (claim.coverage.compact_idle), so it is said once.
	idle string
}

// Sweep keeps a claim's coverage directory from filling (feature
// exercisedLines): it folds the files the Run's processes wrote into one
// (Compact) when there are many or the mount is a quarter used, and says,
// once each, when the mount is nearly full (claim.coverage.nearly_full) or
// full (claim.coverage.full, with an alarm). A full mount means the
// services lost writes (ENOSPC), and so does a file the services left half
// written or without a start marker (claim.coverage.write_failed, alarm):
// ENOSPC between two sweeps leaves exactly that once the compaction freed
// the room. The claim's lines are unknown from then on: Count answers
// coverage_too_large instead of taking the lost lines for lines that did not
// run. A sweep never waits for a count that holds the compaction lock, and
// skips a released claim.
func (k *Counter) Sweep(ctx context.Context, c Claim) {
	if c.Dir == "" || ctx.Err() != nil || k.released(c.Dir) {
		return
	}
	f, haveFill := fillOf(c.Dir)
	k.observePressure(c.Dir, f, haveFill)
	if bad := k.failedWrites(c.Dir, c.Log); bad > 0 {
		k.mark(c.Dir, func(st *dirState) bool { done := st.full; st.full = true; return !done }, func() {
			c.Log.Error("claim.coverage.write_failed", "files", bad, "alarm", true)
		})
	}
	if files := measureDir(c.Dir).files; files >= SweepFiles || (haveFill && f.Total > 0 && float64(f.Used) >= compactAbove*float64(f.Total)) {
		switch st, err := tryCompact(ctx, c.Dir, settleAge); {
		case errors.Is(err, errBusy):
			k.compactIdle(c, haveFill, f, files, "busy", CompactStats{})
		case err != nil:
			k.compactFailed(c, err, files)
		case st.Merged > 0:
			k.compactOK(c.Dir)
			c.Log.Info("claim.coverage.compacted", "files", st.Merged, "kept", st.Kept, "bytesBefore", st.BytesBefore, "bytesAfter", st.BytesAfter)
			f, haveFill = fillOf(c.Dir)
			k.observePressure(c.Dir, f, haveFill)
		default:
			k.compactIdle(c, haveFill, f, files, "nothing_folded", st)
		}
	}
	if !haveFill || f.Total == 0 {
		return
	}
	switch free := f.Total - min(f.Used, f.Total); {
	case free < freeBytesMin || f.FreeInodes < freeInodesMin:
		k.mark(c.Dir, func(st *dirState) bool { done := st.full; st.full = true; return !done }, func() {
			c.Log.Error("claim.coverage.full", "usedBytes", f.Used, "totalBytes", f.Total, "freeInodes", f.FreeInodes, "alarm", true)
		})
	case float64(f.Used) >= nearlyFull*float64(f.Total):
		k.mark(c.Dir, func(st *dirState) bool { done := st.warned; st.warned = true; return !done }, func() {
			c.Log.Warn("claim.coverage.nearly_full", "usedBytes", f.Used, "totalBytes", f.Total, "freeInodes", f.FreeInodes)
		})
	}
}

// compactIdle says, once per distinct reason, that a sweep of a directory
// whose mount is full folded nothing and failed with no error: the one way
// a full mount stays full with no other line (claim.coverage.compact_idle,
// with the files it kept by reason).
func (k *Counter) compactIdle(c Claim, haveFill bool, f Fill, files int, why string, st CompactStats) {
	if !haveFill || f.Total == 0 || (f.Total-min(f.Used, f.Total) >= freeBytesMin && f.FreeInodes >= freeInodesMin) {
		return
	}
	key := fmt.Sprintf("%s/%+v", why, st.Why)
	k.mu.Lock()
	d := k.stateLocked(c.Dir)
	same, released := d.idle == key, d.released
	if !released {
		d.idle = key
	}
	k.mu.Unlock()
	if same || released {
		return
	}
	w := st.Why
	c.Log.Warn("claim.coverage.compact_idle", "why", why, "files", files, "kept", st.Kept, "noStart", w.NoStart, "young", w.Young,
		"bound", w.Bound, "unreadable", w.Unreadable, "unparsed", w.Unparsed, "conflict", w.Conflict, "partial", w.Partial, "alarm", true)
}

// compactFailed logs a compaction failure once per distinct failure, and
// marks the claim's coverage lost when the compaction dropped files it
// could not merge (claim.coverage.write_failed, as for a failed write).
func (k *Counter) compactFailed(c Claim, err error, files int) {
	if errors.Is(err, ErrLost) {
		k.mark(c.Dir, func(st *dirState) bool { done := st.full; st.full = true; return !done }, func() {
			c.Log.Error("claim.coverage.write_failed", "files", files, "alarm", true, "err", err)
		})
	}
	k.mu.Lock()
	st := k.stateLocked(c.Dir)
	same := st.compactErr == err.Error()
	st.compactErr = err.Error()
	released := st.released
	k.mu.Unlock()
	if !same && !released {
		c.Log.Warn("claim.coverage.compact_failed", "err", err, "files", files)
	}
}

// compactOK forgets the last failure: the next one is news again.
func (k *Counter) compactOK(dir string) {
	k.mu.Lock()
	k.stateLocked(dir).compactErr = ""
	k.mu.Unlock()
}

// observePressure records that dir's mount was seen nearly full or out of
// bytes or inodes: the only state in which a coverage write can fail for
// lack of space.
func (k *Counter) observePressure(dir string, f Fill, ok bool) {
	if !ok || f.Total == 0 {
		return
	}
	free := f.Total - min(f.Used, f.Total)
	if float64(f.Used) < nearlyFull*float64(f.Total) && free >= freeBytesMin && f.FreeInodes >= freeInodesMin {
		return
	}
	k.mu.Lock()
	k.stateLocked(dir).pressured = true
	k.mu.Unlock()
}

// mark applies set to dir's state under the lock, and runs say when it
// changed something and the claim is not released.
func (k *Counter) mark(dir string, set func(*dirState) bool, say func()) {
	k.mu.Lock()
	st := k.stateLocked(dir)
	changed := !st.released && set(st)
	k.mu.Unlock()
	if changed {
		say()
	}
}

func (k *Counter) stateLocked(dir string) *dirState {
	if k.dirs == nil {
		k.dirs = map[string]*dirState{}
	}
	st := k.dirs[dir]
	if st == nil {
		st = &dirState{seen: map[string]bool{}}
		k.dirs[dir] = st
	}
	return st
}

func (k *Counter) released(dir string) bool {
	k.mu.Lock()
	defer k.mu.Unlock()
	return k.stateLocked(dir).released
}

// lost: a sweep saw dir's mount full or a write fail, so the services lost
// coverage writes.
func (k *Counter) lost(dir string) bool {
	k.mu.Lock()
	defer k.mu.Unlock()
	return k.stateLocked(dir).full
}

// Forget ends a claim's directory: its state goes and no sweep in flight
// brings it back. Called as the claim is released.
func (k *Counter) Forget(dir string) {
	k.mu.Lock()
	defer k.mu.Unlock()
	st := k.stateLocked(dir)
	*st = dirState{released: true}
}

// failedWrites counts the coverage files, not yet checked and older than
// settleAge, that a failed write leaves: the services' own files that end
// anywhere but at the closing brace V8's JSON ends with, and files whose pid
// left no start marker (the preload's marker write failed too). A write only
// fails for lack of space, so nothing counts unless a sweep saw the mount
// nearly full: a file with no marker is also what a child process that
// inherited NODE_V8_COVERAGE without the preload leaves, and an unfinished
// one on a quiet mount is for the reader to skip. Cheap: names and the last
// byte of each new file.
func (k *Counter) failedWrites(dir string, log *slog.Logger) int {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return 0
	}
	starts := map[string]bool{}
	for _, e := range entries {
		if e.Type().IsRegular() && strings.HasPrefix(e.Name(), exercised.StartMarkerPrefix) {
			starts[pidOf(e.Name(), exercised.StartMarkerPrefix)] = true
		}
	}
	bad := 0
	now := time.Now()
	for _, e := range entries {
		n := e.Name()
		if !e.Type().IsRegular() || !strings.HasPrefix(n, "coverage-") || !strings.HasSuffix(n, ".json") || isMerged(n) {
			continue
		}
		k.mu.Lock()
		seen := k.stateLocked(dir).seen[n]
		k.mu.Unlock()
		if seen {
			continue
		}
		info, err := e.Info()
		if err != nil || now.Sub(info.ModTime()) < settleAge {
			continue // may be being written
		}
		suspect := !starts[pidOf(n, "coverage-")] || !endsWithBrace(filepath.Join(dir, n), info.Size())
		k.mu.Lock()
		st := k.stateLocked(dir)
		pressured := st.pressured
		if suspect && !pressured {
			// the mount may not be full yet: look again at the next sweep
			// while it is young, then leave it to the reader
			k.mu.Unlock()
			if now.Sub(info.ModTime()) >= 5*settleAge && log != nil {
				log.Debug("claim.coverage.unfinished_file", "file", n)
				k.mu.Lock()
				k.stateLocked(dir).seen[n] = true
				k.mu.Unlock()
			}
			continue
		}
		st.seen[n] = true
		k.mu.Unlock()
		if suspect {
			bad++
		}
	}
	return bad
}

// endsWithBrace: the file's last non-blank byte is '}'. The services write
// the directory: a link or a FIFO swapped in after the listing is not read.
func endsWithBrace(p string, size int64) bool {
	if size == 0 {
		return false
	}
	f, info, err := exercised.OpenCoverageFile(p)
	if err != nil {
		return false
	}
	defer func() { _ = f.Close() }()
	size = min(size, info.Size())
	if size == 0 {
		return false
	}
	tail := make([]byte, min(size, 16))
	if _, err := f.ReadAt(tail, size-int64(len(tail))); err != nil {
		return false
	}
	return strings.HasSuffix(strings.TrimRight(string(tail), " \t\r\n"), "}")
}

// unknownResults is the answer when coverage was lost: every JS file
// coverage_too_large, as when it went past the reader's bounds.
func unknownResults(ctx context.Context, files []exercised.File, read exercised.Source) []exercised.Result {
	out := exercised.MeasureContext(ctx, files, nil, read)
	for i := range out {
		if out[i].Reason == exercised.ReasonNoCoverageWritten {
			out[i].Reason = exercised.ReasonCoverageTooLarge
		}
	}
	return out
}
