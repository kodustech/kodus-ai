package coverage

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/clock"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/exercised"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

func fromTestdata(p string) ([]byte, error) {
	return os.ReadFile(filepath.Join("..", "..", "exercised", "testdata", filepath.Base(p)))
}

// writeProcess writes what one Node process leaves: its start marker and the
// coverage it wrote on exit.
func writeProcess(t *testing.T, dir string, pid int, raw string) {
	t.Helper()
	name := "coverage-" + strconv.Itoa(pid) + "-1700000000000-0.json"
	if err := writeAsStarted(dir, name, []byte(raw)); err != nil {
		t.Fatal(err)
	}
}

func coverageFilesOf(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), "coverage-") && strings.HasSuffix(e.Name(), ".json") {
			out = append(out, e.Name())
		}
	}
	return out
}

func answerOf(t *testing.T, dir, path string, lines ...int) (exercised.Result, error) {
	t.Helper()
	res, err := exercised.Answer(context.Background(), []exercised.File{{Path: path, Lines: lines}}, dir, fromTestdata)
	return res[0], err
}

// flipped is the plain fixture of a process that ran never() and not ran():
// each Node process ran another part of the app.
func flipped(t *testing.T) string {
	t.Helper()
	s := string(fixture(t, "coverage-plain.json"))
	s = strings.ReplaceAll(s, `"count": 1`, `"count": 7`)
	s = strings.Replace(s, `"endOffset": 35,
       "count": 7`, `"endOffset": 35,
       "count": 0`, 1)
	s = strings.Replace(s, `"endOffset": 89,
       "count": 0`, `"endOffset": 89,
       "count": 3`, 1)
	return s
}

// Many processes each write a full V8 file on exit; the Run's directory
// fills long before the end. A compaction folds the files of finished
// processes into one that keeps what the reader unions (each character that
// ran in any file), and removes them.
func TestCompactFoldsManyFilesIntoOneThatAnswersTheSame(t *testing.T) {
	dir := t.TempDir()
	plain, other := string(fixture(t, "coverage-plain.json")), flipped(t)
	for pid := 1; pid <= 200; pid++ {
		if pid%2 == 0 {
			writeProcess(t, dir, pid, other)
		} else {
			writeProcess(t, dir, pid, plain)
		}
	}
	// Before: 200 files are past the reader's bound.
	if r, err := answerOf(t, dir, "src/plain.js", 2, 6, 7); err == nil || r.Measured {
		t.Fatalf("200 files read %+v %v, want coverage_too_large", r, err)
	}
	before := measureDir(dir)
	st, err := Compact(context.Background(), dir, 0)
	if err != nil {
		t.Fatal(err)
	}
	if got := coverageFilesOf(t, dir); len(got) != 1 {
		t.Fatalf("%d coverage files left, want 1: %v", len(got), got)
	}
	if st.Merged != 200 || st.Kept != 0 {
		t.Fatalf("stats %+v, want 200 merged and none kept", st)
	}
	if after := measureDir(dir); after.bytes >= before.bytes/20 {
		t.Fatalf("%d bytes left of %d: nothing pruned", after.bytes, before.bytes)
	}
	// ran() is line 2, never() lines 6 and 7: both ran in some process.
	r, err := answerOf(t, dir, "src/plain.js", 2, 6, 7)
	if err != nil || !r.Measured || r.Exercised != 3 {
		t.Fatalf("after: %+v %v, want 3 of 3 exercised", r, err)
	}
	// The markers stay: a process still alive writes more under its pid.
	if got := measureDirAll(dir); got.markers != 200 {
		t.Fatalf("%d start markers, want 200", got.markers)
	}
}

// The merge is the reader's own union: files of one kind give the same
// count whether merged or not, a source map included.
func TestCompactKeepsTheSourceMapCache(t *testing.T) {
	dir := t.TempDir()
	typed := string(fixture(t, "coverage-typed.json"))
	writeProcess(t, dir, 1, typed)
	writeProcess(t, dir, 2, typed)
	want, err := answerOf(t, dir, "src/typed.ts", 2, 6, 7)
	if err != nil || !want.Measured {
		t.Fatalf("before: %+v %v", want, err)
	}
	if _, err := Compact(context.Background(), dir, 0); err != nil {
		t.Fatal(err)
	}
	got, err := answerOf(t, dir, "src/typed.ts", 2, 6, 7)
	if err != nil || got != want {
		t.Fatalf("after: %+v %v, want %+v", got, err, want)
	}
	if n := len(coverageFilesOf(t, dir)); n != 1 {
		t.Fatalf("%d files, want 1", n)
	}
}

// A later compaction adds to the earlier one; it never loses it.
func TestCompactAddsToAnEarlierMerge(t *testing.T) {
	dir := t.TempDir()
	writeProcess(t, dir, 1, string(fixture(t, "coverage-plain.json")))
	writeProcess(t, dir, 2, string(fixture(t, "coverage-plain.json")))
	if _, err := Compact(context.Background(), dir, 0); err != nil {
		t.Fatal(err)
	}
	writeProcess(t, dir, 3, flipped(t))
	if _, err := Compact(context.Background(), dir, 0); err != nil {
		t.Fatal(err)
	}
	if n := len(coverageFilesOf(t, dir)); n != 1 {
		t.Fatalf("%d files, want 1", n)
	}
	if r, err := answerOf(t, dir, "src/plain.js", 2, 6, 7); err != nil || r.Exercised != 3 {
		t.Fatalf("got %+v %v, want 3 exercised", r, err)
	}
}

// What a compaction cannot vouch for stays as it is for the reader to
// judge: a file still being written, one no started process wrote, one a
// minute too young, and coverage no V8 writes (which still fails closed).
func TestCompactLeavesWhatItCannotMerge(t *testing.T) {
	dir := t.TempDir()
	plain := string(fixture(t, "coverage-plain.json"))
	writeProcess(t, dir, 1, plain)
	writeProcess(t, dir, 2, plain)
	writeProcess(t, dir, 3, `{"result":[`) // being written
	if err := os.WriteFile(filepath.Join(dir, "coverage-9-1-0.json"), []byte(plain), 0o600); err != nil {
		t.Fatal(err) // no start marker: no started process wrote it
	}
	forged := strings.Replace(plain, `"startOffset": 0`, `"startOffset": -4`, 1)
	writeProcess(t, dir, 4, forged)
	st, err := Compact(context.Background(), dir, 0)
	if err != nil {
		t.Fatal(err)
	}
	if st.Merged != 2 || st.Kept != 3 {
		t.Fatalf("stats %+v, want 2 merged and 3 kept", st)
	}
	for _, n := range []string{"coverage-3-1700000000000-0.json", "coverage-9-1-0.json", "coverage-4-1700000000000-0.json"} {
		if _, err := os.Stat(filepath.Join(dir, n)); err != nil {
			t.Fatalf("%s was removed: %v", n, err)
		}
	}
	if _, err := answerOf(t, dir, "src/plain.js", 2); err == nil || !strings.Contains(err.Error(), "no V8") {
		t.Fatalf("the forged file still fails the answer closed, got %v", err)
	}
}

func TestCompactLeavesAFileYoungerThanMinAge(t *testing.T) {
	dir := t.TempDir()
	writeProcess(t, dir, 1, string(fixture(t, "coverage-plain.json")))
	writeProcess(t, dir, 2, string(fixture(t, "coverage-plain.json")))
	st, err := Compact(context.Background(), dir, time.Hour)
	if err != nil || st.Merged != 0 || len(coverageFilesOf(t, dir)) != 2 {
		t.Fatalf("stats %+v %v, files %v", st, err, coverageFilesOf(t, dir))
	}
}

// Another script at the same URL with another length is another file
// (another build): never folded into the first's.
func TestCompactNeverFoldsScriptsOfAnotherLength(t *testing.T) {
	dir := t.TempDir()
	plain := string(fixture(t, "coverage-plain.json"))
	longer := strings.Replace(plain, `"endOffset": 132`, `"endOffset": 140`, 1)
	writeProcess(t, dir, 1, plain)
	writeProcess(t, dir, 2, longer)
	if _, err := Compact(context.Background(), dir, 0); err != nil {
		t.Fatal(err)
	}
	r, err := answerOf(t, dir, "src/plain.js", 2)
	if err != nil || !r.Measured {
		t.Fatalf("got %+v %v", r, err)
	}
}

// fakeFill stands in for statfs on the coverage directory.
func fakeFill(used, total uint64, freeInodes uint64) func(string) (Fill, bool) {
	return func(string) (Fill, bool) { return Fill{Used: used, Total: total, FreeInodes: freeInodes}, true }
}

func withFill(t *testing.T, f func(string) (Fill, bool)) {
	t.Helper()
	old, oldAge := fillOf, settleAge
	fillOf, settleAge = f, 0
	t.Cleanup(func() { fillOf, settleAge = old, oldAge })
}

func TestSweepCompactsADirectoryWithManyFiles(t *testing.T) {
	var logs bytes.Buffer
	c := claimWith(t, &logs)
	withFill(t, fakeFill(10<<20, 128<<20, 1000))
	for pid := 1; pid <= SweepFiles; pid++ {
		writeProcess(t, c.Dir, pid, string(fixture(t, "coverage-plain.json")))
	}
	k := &Counter{Clock: clock.NewFake(time.Unix(0, 0))}
	k.Sweep(context.Background(), c)
	if n := len(coverageFilesOf(t, c.Dir)); n != 1 {
		t.Fatalf("%d files, want 1", n)
	}
	if !strings.Contains(logs.String(), `"msg":"claim.coverage.compacted"`) || strings.Contains(logs.String(), "plain.js") {
		t.Fatalf("logs: %s", logs.String())
	}
}

func TestSweepLeavesAQuietDirectoryAlone(t *testing.T) {
	var logs bytes.Buffer
	c := claimWith(t, &logs)
	withFill(t, fakeFill(1<<20, 128<<20, 1000))
	writeProcess(t, c.Dir, 1, string(fixture(t, "coverage-plain.json")))
	writeProcess(t, c.Dir, 2, string(fixture(t, "coverage-plain.json")))
	(&Counter{Clock: clock.NewFake(time.Unix(0, 0))}).Sweep(context.Background(), c)
	if n := len(coverageFilesOf(t, c.Dir)); n != 2 {
		t.Fatalf("%d files, a small directory is not compacted", n)
	}
}

// A mount that fills anyway is an event, once, with an alarm: the claim's
// coverage lost writes (ENOSPC in the services), and what it answers is
// unknown, never a count that took the missing lines for lines that did not
// run.
func TestAFullMountIsReportedOnceAndTheCountIsUnknown(t *testing.T) {
	var logs bytes.Buffer
	c := claimWith(t, &logs)
	withFill(t, fakeFill(128<<20-1000, 128<<20, 1000))
	writeProcess(t, c.Dir, 1, string(fixture(t, "coverage-plain.json")))
	k := &Counter{Flusher: &writingFlusher{dir: c.Dir, coverage: fixture(t, "coverage-plain.json")}, Clock: clock.NewFake(time.Unix(0, 0))}
	k.Sweep(context.Background(), c)
	k.Sweep(context.Background(), c)
	if n := strings.Count(logs.String(), `"msg":"claim.coverage.full"`); n != 1 || !strings.Contains(logs.String(), `"alarm":true`) {
		t.Fatalf("want one claim.coverage.full with an alarm, logs: %s", logs.String())
	}
	got := k.Count(context.Background(), c, request)
	if r := got.Files[0].Reason; got.Files[0].Status != protocol.StepResultBodyExercisedFilesItemStatusUnknown || r == nil || *r != protocol.StepResultBodyExercisedFilesItemReasonCoverageTooLarge {
		t.Fatalf("a full mount answered %+v, want coverage_too_large", got.Files[0])
	}
}

func TestANearlyFullMountWarnsOnceAndKeepsCounting(t *testing.T) {
	var logs bytes.Buffer
	c := claimWith(t, &logs)
	withFill(t, fakeFill(100<<20, 128<<20, 1000))
	k := &Counter{Flusher: &writingFlusher{dir: c.Dir, coverage: fixture(t, "coverage-plain.json")}, Clock: clock.NewFake(time.Unix(0, 0))}
	k.Sweep(context.Background(), c)
	k.Sweep(context.Background(), c)
	if n := strings.Count(logs.String(), `"msg":"claim.coverage.nearly_full"`); n != 1 {
		t.Fatalf("%d nearly_full lines, want 1: %s", n, logs.String())
	}
	if strings.Contains(logs.String(), "claim.coverage.full") {
		t.Fatalf("not full yet: %s", logs.String())
	}
	got := k.Count(context.Background(), c, request)
	if got.Files[0].Status != protocol.StepResultBodyExercisedFilesItemStatusMeasured {
		t.Fatalf("got %+v", got.Files[0])
	}
}

// Running out of inodes is as full as running out of bytes.
func TestAMountOutOfInodesIsFull(t *testing.T) {
	var logs bytes.Buffer
	c := claimWith(t, &logs)
	withFill(t, fakeFill(1<<20, 128<<20, 3))
	(&Counter{Clock: clock.NewFake(time.Unix(0, 0))}).Sweep(context.Background(), c)
	if !strings.Contains(logs.String(), `"msg":"claim.coverage.full"`) {
		t.Fatalf("logs: %s", logs.String())
	}
}

// The count compacts what is there before it reads, so a directory the
// sweep did not reach in time is no longer past the reader's bound.
func TestCountCompactsBeforeItReads(t *testing.T) {
	var logs bytes.Buffer
	c := claimWith(t, &logs)
	withFill(t, func(string) (Fill, bool) { return Fill{}, false })
	for pid := 1; pid <= 100; pid++ {
		writeProcess(t, c.Dir, pid, string(fixture(t, "coverage-plain.json")))
	}
	f := &writingFlusher{dir: c.Dir, coverage: fixture(t, "coverage-plain.json")}
	got := (&Counter{Flusher: f, Clock: clock.NewFake(time.Unix(0, 0))}).Count(context.Background(), c, request)
	if js := got.Files[0]; js.Status != protocol.StepResultBodyExercisedFilesItemStatusMeasured || string(js.ExercisedLines) != "1" {
		t.Fatalf("got %+v exercised=%s", js, js.ExercisedLines)
	}
}

// A sweep that was in flight when the claim was released does not bring its
// directory's state back or compact what is gone.
func TestAReleasedClaimIsNotSweptAgain(t *testing.T) {
	var logs bytes.Buffer
	c := claimWith(t, &logs)
	withFill(t, fakeFill(1<<20, 128<<20, 1))
	k := &Counter{Clock: clock.NewFake(time.Unix(0, 0))}
	k.Forget(c.Dir)
	k.Sweep(context.Background(), c)
	if strings.Contains(logs.String(), "claim.coverage") {
		t.Fatalf("a released claim was swept: %s", logs.String())
	}
}

// dirCount is every entry of the directory that counts, by kind.
type dirCount struct{ files, markers int }

func measureDirAll(dir string) dirCount {
	var c dirCount
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		switch {
		case strings.HasPrefix(e.Name(), "coverage-") && strings.HasSuffix(e.Name(), ".json"):
			c.files++
		case strings.HasPrefix(e.Name(), exercised.StartMarkerPrefix):
			c.markers++
		}
	}
	return c
}

// A later file of the lowest pid must not replace a merged file that was not
// folded in this pass (its script has another length under the same URL):
// that file holds coverage nothing else does.
func TestCompactNeverOverwritesAMergedFileItDidNotFold(t *testing.T) {
	dir := t.TempDir()
	plain := string(fixture(t, "coverage-plain.json"))
	longer := strings.Replace(plain, `"endOffset": 132`, `"endOffset": 140`, 1)
	if err := writeAsStarted(dir, "coverage-1-merged.json", []byte(longer)); err != nil {
		t.Fatal(err)
	}
	writeProcess(t, dir, 1, plain)
	writeProcess(t, dir, 2, plain)
	if _, err := Compact(context.Background(), dir, 0); err != nil {
		t.Fatal(err)
	}
	if got := coverageFilesOf(t, dir); len(got) != 2 {
		t.Fatalf("%d files, want the earlier merged file and the new one: %v", len(got), got)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "coverage-1-merged.json"))
	if err != nil || !strings.Contains(string(raw), `"endOffset": 140`) {
		t.Fatalf("the earlier merged file was replaced: %v", err)
	}
}

// A write that failed (ENOSPC between two sweeps) leaves half a JSON or a
// process with no start marker. The reader skips both, so the count would be
// short: the sweep marks the claim's coverage lost.
func TestASweepThatFindsAFailedWriteMarksTheCoverageLost(t *testing.T) {
	t.Run("nearly full", func(t *testing.T) { failedWriteCase(t, fakeFill(100<<20, 128<<20, 1000)) })
}

// The mount's peak usage gates the verdict: a quiet mount cannot have run
// out of space, so a file with no marker (a child process without the
// preload) or still unfinished is not a failed write.
func TestAQuietMountNeverReportsAFailedWrite(t *testing.T) {
	for name, setup := range map[string]func(dir string){
		"truncated": func(dir string) { writeProcess(t, dir, 5, `{"result":[{"scriptId":"1","url":"file:///app/src/pl`) },
		"no marker": func(dir string) {
			_ = os.WriteFile(filepath.Join(dir, "coverage-6-1-0.json"), fixture(t, "coverage-plain.json"), 0o600)
		},
	} {
		t.Run(name, func(t *testing.T) {
			var logs bytes.Buffer
			c := claimWith(t, &logs)
			withFill(t, fakeFill(43<<20, 128<<20, 1000))
			writeProcess(t, c.Dir, 1, string(fixture(t, "coverage-plain.json")))
			setup(c.Dir)
			k := &Counter{Clock: clock.NewFake(time.Unix(0, 0))}
			k.Sweep(context.Background(), c)
			if strings.Contains(logs.String(), "write_failed") || strings.Contains(logs.String(), `"alarm":true`) {
				t.Fatalf("a quiet mount raised an alarm: %s", logs.String())
			}
			if k.lost(c.Dir) {
				t.Fatal("coverage marked lost on a quiet mount")
			}
		})
	}
}

func failedWriteCase(t *testing.T, fill func(string) (Fill, bool)) {
	t.Helper()
	for name, setup := range map[string]func(dir string){
		"truncated": func(dir string) { writeProcess(t, dir, 5, `{"result":[{"scriptId":"1","url":"file:///app/src/pl`) },
		"no marker": func(dir string) {
			_ = os.WriteFile(filepath.Join(dir, "coverage-6-1-0.json"), fixture(t, "coverage-plain.json"), 0o600)
		},
	} {
		t.Run(name, func(t *testing.T) {
			var logs bytes.Buffer
			c := claimWith(t, &logs)
			withFill(t, fill)
			writeProcess(t, c.Dir, 1, string(fixture(t, "coverage-plain.json")))
			setup(c.Dir)
			k := &Counter{Flusher: &writingFlusher{dir: c.Dir, coverage: fixture(t, "coverage-plain.json")}, Clock: clock.NewFake(time.Unix(0, 0))}
			k.Sweep(context.Background(), c)
			k.Sweep(context.Background(), c)
			if n := strings.Count(logs.String(), `"msg":"claim.coverage.write_failed"`); n != 1 || !strings.Contains(logs.String(), `"alarm":true`) {
				t.Fatalf("want one claim.coverage.write_failed with an alarm: %s", logs.String())
			}
			got := k.Count(context.Background(), c, request)
			if r := got.Files[0].Reason; got.Files[0].Status != protocol.StepResultBodyExercisedFilesItemStatusUnknown || r == nil || *r != protocol.StepResultBodyExercisedFilesItemReasonCoverageTooLarge {
				t.Fatalf("answered %+v, want coverage_too_large", got.Files[0])
			}
		})
	}
}

// A count holds the compaction lock while it maps (up to MaxMeasure): the
// sweep, which runs beside the agent's lease and dead-man work, never waits
// for it.
func TestASweepDoesNotWaitForABusyCount(t *testing.T) {
	var logs bytes.Buffer
	c := claimWith(t, &logs)
	withFill(t, fakeFill(1<<20, 128<<20, 1000))
	for pid := 1; pid <= SweepFiles; pid++ {
		writeProcess(t, c.Dir, pid, string(fixture(t, "coverage-plain.json")))
	}
	compactMu.Lock()
	done := make(chan struct{})
	go func() {
		(&Counter{Clock: clock.NewFake(time.Unix(0, 0))}).Sweep(context.Background(), c)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		compactMu.Unlock()
		t.Fatal("the sweep waited for the compaction lock")
	}
	compactMu.Unlock()
	if n := len(coverageFilesOf(t, c.Dir)); n != SweepFiles {
		t.Fatalf("%d files: a busy sweep compacts nothing", n)
	}
}

func TestACompactionStopsWithItsContext(t *testing.T) {
	dir := t.TempDir()
	for pid := 1; pid <= 4; pid++ {
		writeProcess(t, dir, pid, string(fixture(t, "coverage-plain.json")))
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := Compact(ctx, dir, 0); err == nil || len(coverageFilesOf(t, dir)) != 4 {
		t.Fatalf("err %v, files %v: an ended context folds nothing", err, coverageFilesOf(t, dir))
	}
}

// fullDir makes a merge write fail with ENOSPC when the directory's files
// plus the merge would pass limit bytes: a tmpfs that is full.
func fullDir(t *testing.T, dir string, limit int64) {
	t.Helper()
	old := writeRaw
	writeRaw = func(f *os.File, raw []byte) error {
		if measureDir(dir).bytes+int64(len(raw)) > limit {
			return syscall.ENOSPC
		}
		return old(f, raw)
	}
	t.Cleanup(func() { writeRaw = old })
}

// The mount filled with a burst of files before a sweep folded them: the
// merge needs room the inputs hold, so it frees them first and recovers.
func TestACompactionOnAFullMountFreesItsInputsAndRecovers(t *testing.T) {
	var logs bytes.Buffer
	c := claimWith(t, &logs)
	withFill(t, fakeFill(128<<20, 128<<20, 1000))
	for pid := 1; pid <= 20; pid++ {
		writeProcess(t, c.Dir, pid, string(fixture(t, "coverage-plain.json")))
	}
	fullDir(t, c.Dir, measureDir(c.Dir).bytes+10)
	k := &Counter{Clock: clock.NewFake(time.Unix(0, 0))}
	for range 3 {
		k.Sweep(context.Background(), c)
	}
	if n := len(coverageFilesOf(t, c.Dir)); n != 1 {
		t.Fatalf("%d files, want 1 merged: %s", n, logs.String())
	}
	if strings.Contains(logs.String(), "compact_failed") {
		t.Fatalf("logs: %s", logs.String())
	}
	if r, err := answerOf(t, c.Dir, "src/plain.js", 2); err != nil || !r.Measured {
		t.Fatalf("got %+v %v", r, err)
	}
}

// A merge that does not fit even with its inputs gone loses their coverage:
// said once as a failed write, the claim's count unknown, no half merge, and
// no repeated log.
func TestAMergeThatNeverFitsIsLostOnceNotEveryTwoSeconds(t *testing.T) {
	var logs bytes.Buffer
	c := claimWith(t, &logs)
	withFill(t, fakeFill(128<<20, 128<<20, 1000))
	for pid := 1; pid <= 20; pid++ {
		writeProcess(t, c.Dir, pid, string(fixture(t, "coverage-plain.json")))
	}
	fullDir(t, c.Dir, 1)
	k := &Counter{Clock: clock.NewFake(time.Unix(0, 0))}
	for range 4 {
		k.Sweep(context.Background(), c)
	}
	if n := strings.Count(logs.String(), "claim.coverage.write_failed"); n != 1 {
		t.Fatalf("%d write_failed logs, want 1: %s", n, logs.String())
	}
	if n := strings.Count(logs.String(), "claim.coverage.compact_failed"); n > 1 {
		t.Fatalf("%d compact_failed logs, want at most 1: %s", n, logs.String())
	}
	if !k.lost(c.Dir) {
		t.Fatal("coverage not marked lost")
	}
	entries, _ := os.ReadDir(c.Dir)
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".merge-") {
			t.Fatalf("half-written %s left", e.Name())
		}
	}
}

// A burst of files fills the mount and the sweep folds none of them (here
// their processes left no start marker): it is said, once, with the reason,
// never a full mount with no line.
func TestAFullMountThatNothingFoldsSaysWhy(t *testing.T) {
	var logs bytes.Buffer
	c := claimWith(t, &logs)
	withFill(t, fakeFill(128<<20, 128<<20, 1000))
	for pid := 1; pid <= 118; pid++ {
		name := "coverage-" + strconv.Itoa(pid) + "-1700000000000-0.json"
		if err := os.WriteFile(filepath.Join(c.Dir, name), fixture(t, "coverage-plain.json"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	k := &Counter{Clock: clock.NewFake(time.Unix(0, 0))}
	for range 4 {
		k.Sweep(context.Background(), c)
	}
	if n := strings.Count(logs.String(), "claim.coverage.compact_idle"); n != 1 {
		t.Fatalf("%d compact_idle logs, want 1: %s", n, logs.String())
	}
	if !strings.Contains(logs.String(), `"noStart":118`) {
		t.Fatalf("reason not named: %s", logs.String())
	}
}

// A process's later flush (v8.takeCoverage resets the counters) lists only
// what ran since, often without the script's top-level function, so its
// widest range is not the script's length. Folded beside another process's
// file, it would be written with a top-level range of that wrong length,
// and the reader would refuse the whole answer. It stays as written, and
// the count after the compaction is the count before it.
func TestCompactLeavesALaterFlushAsWrittenAndItStillCounts(t *testing.T) {
	dir := t.TempDir()
	typed := string(fixture(t, "coverage-typed.json"))
	later := strings.Replace(typed, `{
     "functionName": "",
     "ranges": [
      {
       "startOffset": 0,
       "endOffset": 255,
       "count": 1
      }
     ],
     "isBlockCoverage": true
    },
`, "", 1)
	if later == typed {
		t.Fatal("the fixture's top-level function was not removed")
	}
	if err := writeAsStarted(dir, "coverage-1-1700000000000-1.json", []byte(later)); err != nil {
		t.Fatal(err)
	}
	writeProcess(t, dir, 2, string(fixture(t, "coverage-plain.json")))
	writeProcess(t, dir, 3, flipped(t))
	want, err := answerOf(t, dir, "src/typed.ts", 2)
	if err != nil || want != (exercised.Result{Path: "src/typed.ts", Changed: 1, Exercised: 1, Measured: true}) {
		t.Fatalf("before: %+v %v, want its line run", want, err)
	}
	st, err := Compact(context.Background(), dir, 0)
	if err != nil {
		t.Fatal(err)
	}
	if st.Merged != 2 || st.Why.Partial != 1 {
		t.Fatalf("stats %+v, want the two whole files merged and the later flush kept", st)
	}
	if got, err := answerOf(t, dir, "src/typed.ts", 2); err != nil || got != want {
		t.Fatalf("after: %+v %v, want %+v", got, err, want)
	}
	if got, err := answerOf(t, dir, "src/plain.js", 2, 6, 7); err != nil || !got.Measured || got.Exercised != 3 {
		t.Fatalf("plain after: %+v %v, want 3 of 3", got, err)
	}
}

// Node's own scripts (node:internal/...) come from its startup snapshot and
// list no top-level function in any flush. The reader never reads them, so
// they must not leave a process's file unfolded as a later flush: on a live
// API every file has dozens of them, and nothing folded until this test.
func TestCompactFoldsFilesThatCarryNodesOwnScripts(t *testing.T) {
	dir := t.TempDir()
	internal := `{
   "scriptId": "9",
   "url": "node:internal/bootstrap/realm",
   "functions": [
    {"functionName": "f", "ranges": [{"startOffset": 40, "endOffset": 90, "count": 1}], "isBlockCoverage": true}
   ]
  },
  `
	plain := string(fixture(t, "coverage-plain.json"))
	withNode := strings.Replace(plain, `"result": [
  `, `"result": [
  `+internal, 1)
	if withNode == plain {
		t.Fatal("the node script was not added")
	}
	writeProcess(t, dir, 2, withNode)
	writeProcess(t, dir, 3, withNode)
	want, err := answerOf(t, dir, "src/plain.js", 2, 6, 7)
	if err != nil || !want.Measured {
		t.Fatalf("before: %+v %v, want measured", want, err)
	}
	st, err := Compact(context.Background(), dir, 0)
	if err != nil {
		t.Fatal(err)
	}
	if st.Merged != 2 || st.Why.Partial != 0 {
		t.Fatalf("stats %+v, want both files folded", st)
	}
	if got, err := answerOf(t, dir, "src/plain.js", 2, 6, 7); err != nil || got != want {
		t.Fatalf("after: %+v %v, want %+v", got, err, want)
	}
}

// A long-lived process flushes at every count; its later flushes list no
// top-level function. They fold into its first flush, which gave each
// script's length, and the answer stays the one the files gave. A later
// flush that reaches past that length is another script: kept as written.
func TestCompactFoldsALaterFlushIntoItsWholeScript(t *testing.T) {
	dir := t.TempDir()
	plain := string(fixture(t, "coverage-plain.json"))
	later := strings.Replace(plain, `{
     "functionName": "",
     "ranges": [
      {
       "startOffset": 0,
       "endOffset": 132,`, `{
     "functionName": "",
     "ranges": [
      {
       "startOffset": 1,
       "endOffset": 131,`, 1)
	if later == plain {
		t.Fatal("the fixture's top-level function was not changed")
	}
	writeProcess(t, dir, 2, plain)
	if err := os.WriteFile(filepath.Join(dir, "coverage-2-1700000009999-0.json"), []byte(later), 0o600); err != nil {
		t.Fatal(err)
	}
	want, err := answerOf(t, dir, "src/plain.js", 2, 6, 7)
	if err != nil || !want.Measured {
		t.Fatalf("before: %+v %v, want measured", want, err)
	}
	st, err := Compact(context.Background(), dir, 0)
	if err != nil {
		t.Fatal(err)
	}
	if st.Merged != 2 || st.Why.Partial != 0 {
		t.Fatalf("stats %+v, want the later flush folded into the first", st)
	}
	if got, err := answerOf(t, dir, "src/plain.js", 2, 6, 7); err != nil || got != want {
		t.Fatalf("after: %+v %v, want %+v", got, err, want)
	}

	past := strings.Replace(later, `"endOffset": 131,`, `"endOffset": 500,`, 1)
	if err := os.WriteFile(filepath.Join(dir, "coverage-2-1700000019999-0.json"), []byte(past), 0o600); err != nil {
		t.Fatal(err)
	}
	if st, err = Compact(context.Background(), dir, 0); err != nil || st.Why.Partial != 1 {
		t.Fatalf("stats %+v %v, want the longer later flush kept", st, err)
	}
}

// A merged file is read again at the next count, beside the later flush a
// long-lived process wrote since. Its source map cache entry must still be
// the same bytes: a map holding & < > (a sourcesContent, a name) written
// HTML-escaped by json.Marshal, or Node's file indented where the merge
// compacts, would never match, and the later flush would never fold.
func TestCompactFoldsALaterFlushIntoAMergedFileWhoseMapHoldsHTMLCharacters(t *testing.T) {
	dir := t.TempDir()
	typed := strings.Replace(string(fixture(t, "coverage-typed.json")), `"file": "typed.js",`, `"file": "typed.js",
    "x_note": "a && b < c > d",`, 1)
	if !strings.Contains(typed, "x_note") {
		t.Fatal("the map was not changed")
	}
	writeProcess(t, dir, 2, typed)
	writeProcess(t, dir, 3, typed)
	if st, err := Compact(context.Background(), dir, 0); err != nil || st.Merged != 2 {
		t.Fatalf("first: %+v %v, want both merged", st, err)
	}
	later := strings.Replace(typed, `{
     "functionName": "",
     "ranges": [
      {
       "startOffset": 0,
       "endOffset": 255,
       "count": 1
      }
     ],
     "isBlockCoverage": true
    },
`, "", 1)
	if later == typed {
		t.Fatal("the fixture's top-level function was not removed")
	}
	if err := os.WriteFile(filepath.Join(dir, "coverage-2-1700000009999-0.json"), []byte(later), 0o600); err != nil {
		t.Fatal(err)
	}
	want, err := answerOf(t, dir, "src/typed.ts", 2)
	if err != nil || !want.Measured {
		t.Fatalf("before: %+v %v, want measured", want, err)
	}
	st, err := Compact(context.Background(), dir, 0)
	if err != nil {
		t.Fatal(err)
	}
	if st.Merged != 1 || st.Why.Partial != 0 || st.Why.Conflict != 0 {
		t.Fatalf("second: %+v, want the later flush folded into the merged file", st)
	}
	if got, err := answerOf(t, dir, "src/typed.ts", 2); err != nil || got != want {
		t.Fatalf("after: %+v %v, want %+v", got, err, want)
	}
}
