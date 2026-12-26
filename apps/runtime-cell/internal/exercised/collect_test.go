package exercised

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func TestAnswerReadsCoverageFilesAndSkipsTheRest(t *testing.T) {
	dir := t.TempDir()
	raw, _ := os.ReadFile(filepath.Join("testdata", "coverage-plain.json"))
	never := strings.ReplaceAll(string(raw), `"count": 1`, `"count": 0`)
	for name, body := range map[string]string{"coverage-1.json": string(raw), "coverage-2.json": "{not json", "notes.txt": never} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(filepath.Join(dir, "coverage-1.json"), filepath.Join(dir, "coverage-3.json")); err != nil {
		t.Fatal(err)
	}
	started(t, dir, 1, 2, 3)
	got, err := Answer(context.Background(), []File{{Path: "src/plain.js", Lines: []int{2, 6}}}, dir, fromTestdata)
	if want := (Result{Path: "src/plain.js", Changed: 2, Exercised: 1, Measured: true}); err != nil || got[0] != want {
		t.Fatalf("got %+v %v, want %+v from the one regular coverage file that parses", got[0], err, want)
	}
}

func TestAMissingDirIsNoCoverage(t *testing.T) {
	got, _ := Answer(context.Background(), []File{{Path: "src/a.js", Lines: []int{1}}}, filepath.Join(t.TempDir(), "absent"), fromTestdata)
	if got[0].Measured || got[0].Reason != ReasonNoCoverageWritten {
		t.Fatalf("got %+v", got[0])
	}
}

func TestCoveragePastTheBoundIsUnknown(t *testing.T) {
	dir := t.TempDir()
	big := `{"result":[],"pad":"` + strings.Repeat("x", MaxCoverageBytes) + `"}`
	if err := os.WriteFile(filepath.Join(dir, "coverage-1.json"), []byte(big), 0o600); err != nil {
		t.Fatal(err)
	}
	started(t, dir, 1)
	got, _ := Answer(context.Background(), []File{{Path: "src/a.js", Lines: []int{1}}}, dir, fromTestdata)
	if got[0].Measured || got[0].Reason != ReasonCoverageTooLarge {
		t.Fatalf("got %+v", got[0])
	}
}

// S1-04: a coverage file counts only when a process the cell's preload
// started wrote it: its pid has the start marker the preload leaves. A file
// no started process wrote (an echo, a process that dropped the preload)
// is skipped, so it can only lower the count, never raise it.
func TestACoverageFileCountsOnlyFromAProcessThePreloadStarted(t *testing.T) {
	dir := t.TempDir()
	raw, _ := os.ReadFile(filepath.Join("testdata", "coverage-plain.json"))
	if err := os.WriteFile(filepath.Join(dir, "coverage-7-1700000000000-0.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	files := []File{{Path: "src/plain.js", Lines: []int{2, 6}}}
	got, err := Answer(context.Background(), files, dir, fromTestdata)
	if err != nil || got[0].Measured || got[0].Reason != ReasonNoCoverageWritten {
		t.Fatalf("a file of no started process counted: %+v %v", got[0], err)
	}
	// Another process's start does not vouch for it either.
	if err := os.WriteFile(filepath.Join(dir, StartMarkerPrefix+"70-1700000000000"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if got, _ := Answer(context.Background(), files, dir, fromTestdata); got[0].Measured {
		t.Fatalf("pid 70's start vouched for pid 7: %+v", got[0])
	}
	if err := os.WriteFile(filepath.Join(dir, StartMarkerPrefix+"7-1699999999000"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if got, err := Answer(context.Background(), files, dir, fromTestdata); err != nil || !got[0].Measured || got[0].Exercised != 1 {
		t.Fatalf("the started process's file: %+v %v", got[0], err)
	}
}

// More process starts than Answer reads is unknown, as more coverage is.
func TestStartsPastTheBoundAreUnknown(t *testing.T) {
	dir := t.TempDir()
	writeCoverage(t, dir, []byte(`{"result":[]}`))
	for i := range MaxStartMarkers + 1 {
		if err := os.WriteFile(filepath.Join(dir, StartMarkerPrefix+strconv.Itoa(1000+i)+"-0"), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	got, err := Answer(context.Background(), []File{{Path: "src/a.js", Lines: []int{1}}}, dir, fromTestdata)
	if !errors.Is(err, ErrCoverageTooLarge) || got[0].Measured || got[0].Reason != ReasonCoverageTooLarge {
		t.Fatalf("got %+v %v", got[0], err)
	}
}

// Answer, the cell's reader, pairs a plain script's later flush with the
// whole flush of its URL wherever the two sit in the directory, as Measure
// does: the later one sorts first here, so the length has to be known
// before any file is painted.
func TestAnswerPaintsAPlainLaterFlushBesideItsWholeFlush(t *testing.T) {
	first := load(t, "coverage-plain.json") // line 6 and 7 never ran
	first.Result[0].Functions[2].Ranges[0].Count = 0
	later := load(t, "coverage-plain.json")
	never := later.Result[0].Functions[2] // [37,89): ran since the last flush
	never.Ranges[0].Count = 3
	later.Result[0].Functions = []Function{never}
	files := []File{{Path: "src/plain.js", Lines: []int{2, 6, 7}}}
	write := func(dir, name string, cov *Coverage) {
		raw, err := json.Marshal(cov)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, name), raw, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	dir := t.TempDir()
	write(dir, "coverage-7-1700000000000-0.json", later)
	write(dir, "coverage-7-1700000000001-0.json", first)
	started(t, dir, 7)
	got, err := Answer(context.Background(), files, dir, fromTestdata)
	if want := (Result{Path: "src/plain.js", Changed: 3, Exercised: 3, Measured: true}); err != nil || got[0] != want {
		t.Fatalf("got %+v %v, want %+v", got[0], err, want)
	}
	alone := t.TempDir()
	write(alone, "coverage-7-1700000000000-0.json", later)
	started(t, alone, 7)
	if got, _ := Answer(context.Background(), files, alone, fromTestdata); got[0].Measured || got[0].Reason != ReasonUnmappedSource {
		t.Fatalf("a later flush alone: got %+v, want unmapped", got[0])
	}
}

// A whole flush longer than MaxScriptUnits never gives a length: a later
// flush is never painted over a checkout file of that size.
func TestAWholeFlushPastMaxScriptUnitsGivesNoLength(t *testing.T) {
	m := newMeasurer(context.Background(), []File{{Path: "src/plain.js", Lines: []int{1}}}, fromTestdata)
	m.whole = map[string]int{}
	huge := Script{URL: "file:///app/src/plain.js", Functions: []Function{{Ranges: []Range{{Start: 0, End: MaxScriptUnits + 1, Count: 1}}}}}
	m.noteWhole(huge, nil)
	if n, ok := m.whole[huge.URL]; ok {
		t.Fatalf("a whole flush of %d units gave the length %d", MaxScriptUnits+1, n)
	}
}

// An ended ctx stops Answer before it reads a file: a count whose wait
// expired (coverage.Counter, without the mapping slot) never holds the
// directory's coverage. The file here cannot be read, so only a check
// before the read answers coverage_too_large.
func TestAnswerReadsNothingOnceCtxEnded(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root reads a file of mode 0")
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "coverage-7-1700000000000-0.json"), []byte("{}"), 0); err != nil {
		t.Fatal(err)
	}
	started(t, dir, 7)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	got, err := Answer(ctx, []File{{Path: "src/plain.js", Lines: []int{2}}}, dir, fromTestdata)
	if !errors.Is(err, ErrCoverageTooLarge) || got[0].Reason != ReasonCoverageTooLarge {
		t.Fatalf("got %+v %v, want coverage_too_large before any read", got[0], err)
	}
}
