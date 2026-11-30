package coverage

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strconv"
	"strings"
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
	s = strings.Replace(s, `"count": 1`, `"count": 7`, -1)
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
	st, err := Compact(dir, 0)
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
	if _, err := Compact(dir, 0); err != nil {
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
	if _, err := Compact(dir, 0); err != nil {
		t.Fatal(err)
	}
	writeProcess(t, dir, 3, flipped(t))
	if _, err := Compact(dir, 0); err != nil {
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
	st, err := Compact(dir, 0)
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
	st, err := Compact(dir, time.Hour)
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
	if _, err := Compact(dir, 0); err != nil {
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
	withFill(t, fakeFill(10<<20, 512<<20, 1000))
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
	withFill(t, fakeFill(1<<20, 512<<20, 1000))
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
	withFill(t, fakeFill(512<<20-1000, 512<<20, 1000))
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
	withFill(t, fakeFill(400<<20, 512<<20, 1000))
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
	withFill(t, fakeFill(1<<20, 512<<20, 3))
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

func TestForgetDropsTheDirectorysState(t *testing.T) {
	var logs bytes.Buffer
	c := claimWith(t, &logs)
	withFill(t, fakeFill(1<<20, 512<<20, 1))
	k := &Counter{Clock: clock.NewFake(time.Unix(0, 0))}
	k.Sweep(context.Background(), c)
	k.Forget(c.Dir)
	k.Sweep(context.Background(), c)
	if n := strings.Count(logs.String(), `"msg":"claim.coverage.full"`); n != 2 {
		t.Fatalf("%d full lines, want 1 per claim directory", n)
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

func TestTheMountIsAFractionOfMemoryBetweenItsBounds(t *testing.T) {
	for _, c := range []struct {
		mem  uint64
		want int
	}{{0, MinDirBytes}, {1 << 30, MinDirBytes}, {4 << 30, 256 << 20}, {64 << 30, MaxDirBytes}} {
		if got := dirBytesFor(c.mem); got != c.want {
			t.Errorf("dirBytesFor(%d) = %d, want %d", c.mem, got, c.want)
		}
	}
}
