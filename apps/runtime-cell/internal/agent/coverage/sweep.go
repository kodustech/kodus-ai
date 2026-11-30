package coverage

import (
	"context"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/exercised"
)

// What a sweep does to a claim's coverage directory.
const (
	// SweepEvery is how often the agent sweeps every instrumented claim.
	SweepEvery = 5 * time.Second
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
// the mount was nearly full or full, so each is said once.
type dirState struct{ warned, full bool }

// Sweep keeps a claim's coverage directory from filling (feature
// exercisedLines): it folds the files the Run's processes wrote into one
// (Compact) when there are many or the mount is a quarter used, and says,
// once each, when the mount is nearly full (claim.coverage.nearly_full) or
// full (claim.coverage.full, with an alarm). A full mount means the
// services lost writes (ENOSPC), so the claim's lines are unknown from then
// on: Count answers coverage_too_large instead of taking the lost lines for
// lines that did not run. A no-op for a claim with no directory.
func (k *Counter) Sweep(ctx context.Context, c Claim) {
	if c.Dir == "" || ctx.Err() != nil {
		return
	}
	f, haveFill := fillOf(c.Dir)
	if files := measureDir(c.Dir).files; files >= SweepFiles || (haveFill && f.Total > 0 && float64(f.Used) >= compactAbove*float64(f.Total)) {
		before := f
		if st, err := Compact(c.Dir, settleAge); err != nil {
			c.Log.Warn("claim.coverage.compact_failed", "err", err, "files", files)
		} else if st.Merged > 0 {
			c.Log.Info("claim.coverage.compacted", "files", st.Merged, "kept", st.Kept, "bytesBefore", st.BytesBefore, "bytesAfter", st.BytesAfter)
			f, haveFill = fillOf(c.Dir)
		}
		_ = before
	}
	if !haveFill || f.Total == 0 {
		return
	}
	st := k.state(c.Dir)
	switch free := f.Total - min(f.Used, f.Total); {
	case free < freeBytesMin || f.FreeInodes < freeInodesMin:
		if !st.full {
			st.full = true
			k.setState(c.Dir, st)
			c.Log.Error("claim.coverage.full", "usedBytes", f.Used, "totalBytes", f.Total, "freeInodes", f.FreeInodes, "alarm", true)
		}
	case float64(f.Used) >= nearlyFull*float64(f.Total):
		if !st.warned {
			st.warned = true
			k.setState(c.Dir, st)
			c.Log.Warn("claim.coverage.nearly_full", "usedBytes", f.Used, "totalBytes", f.Total, "freeInodes", f.FreeInodes)
		}
	}
}

func (k *Counter) state(dir string) dirState {
	k.mu.Lock()
	defer k.mu.Unlock()
	return k.dirs[dir]
}

func (k *Counter) setState(dir string, s dirState) {
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.dirs == nil {
		k.dirs = map[string]dirState{}
	}
	k.dirs[dir] = s
}

// lost: a sweep saw dir's mount full, so the services lost coverage writes.
func (k *Counter) lost(dir string) bool { return k.state(dir).full }

// Forget drops what a sweep kept of a claim's directory, as the claim goes.
func (k *Counter) Forget(dir string) {
	k.mu.Lock()
	defer k.mu.Unlock()
	delete(k.dirs, dir)
}

// unknownResults is the answer when coverage was lost: every JS file
// coverage_too_large, as when it went past the reader's bounds.
func unknownResults(files []exercised.File, read exercised.Source) []exercised.Result {
	out := exercised.MeasureContext(context.Background(), files, nil, read)
	for i := range out {
		if out[i].Reason == exercised.ReasonNoCoverageWritten {
			out[i].Reason = exercised.ReasonCoverageTooLarge
		}
	}
	return out
}
