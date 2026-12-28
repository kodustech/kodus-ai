package dockergvisor

import (
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/buildprogress"
)

// Under a claim cgroup parent that bounds every builder of the claim
// together, a builder gets the claim's memory (capped at the parent's), not
// a hard part of it. It used to split it the same with or without a parent:
// three builds of an 8 GB claim got 2730m each and a bundler's was killed.
// Without a parent the split stays.
func TestLaneMemoryLetsTheClaimParentBoundTheBuilders(t *testing.T) {
	for _, tc := range []struct {
		name     string
		mem      string
		size     int
		parentMB int
		want     string
	}{
		{"parent, three lanes", "8192m", 3, 8192, "8192m"},
		{"parent lowered under the claim", "8192m", 3, 6144, "6144m"},
		{"parent, one lane", "8g", 1, 8192, "8g"},
		{"parent, memory unreadable", "lots", 2, 4096, "4096m"},
		{"no parent, three lanes", "8192m", 3, 0, "2730m"},
		{"no parent, two lanes", "4g", 2, 0, "2048m"},
		{"no parent, one lane", "8g", 1, 0, "8g"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := laneMemory(tc.mem, tc.size, tc.parentMB); got != tc.want {
				t.Fatalf("laneMemory(%q, %d, %d) = %q, want %q", tc.mem, tc.size, tc.parentMB, got, tc.want)
			}
		})
	}
}

// The parent's memory is read from a group that has one; a group without a
// parent (claim limits off) bounds nothing.
func TestParentMemMBNeedsAParent(t *testing.T) {
	var g limitGroup
	g.limits.MemoryBytes = 8 << 30
	if got := parentMemMB(g); got != 0 {
		t.Fatalf("no parent: %d MB, want 0", got)
	}
	g.parent = "kodusabc.slice"
	if got := parentMemMB(g); got != 8192 {
		t.Fatalf("parent: %d MB, want 8192", got)
	}
}

// A builder's step whose child process the kernel killed (the shell prints
// "Killed", pnpm exits 1) is a build out of memory, like a builder killed at
// its limit. It used to read as the project's own failure (toolchain
// compose_up, "the project failed to build or start"), and the build was not
// tried again alone with the claim's memory.
func TestStepKilledForMemory(t *testing.T) {
	failed := `#19 ERROR: process "/bin/sh -c pnpm run build:apps" did not complete successfully: exit code: `
	for _, tc := range []struct {
		name  string
		lines []string
		want  bool
	}{
		{"shell says Killed, pnpm exits 1", []string{"#19 52.70 Killed", "#19 52.81  ELIFECYCLE  Command failed with exit code 1.", failed + "1"}, true},
		{"bash names the killed child", []string{"#19 40.1 /bin/sh: line 1:    42 Killed                  node build.js", failed + "1"}, true},
		{"a runner says SIGKILL", []string{"#19 33.0 Error: command failed with signal SIGKILL", failed + "1"}, true},
		{"the step itself exits 137", []string{"#19 52.70 building...", failed + "137"}, true},
		{"a plain failure", []string{"#19 2.0 error TS2322: Type 'string' is not assignable to type 'number'.", failed + "1"}, false},
		{"Killed as a word in a line", []string{"#19 2.0 Killed 3 stale workers before starting", failed + "1"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tr := buildprogress.New()
			tr.Line("#19 [api build 7/9] RUN pnpm run build:apps")
			for _, l := range tc.lines {
				tr.Line(l)
			}
			if got := stepKilledForMemory(tr); got != tc.want {
				f, _ := tr.Failure()
				t.Fatalf("stepKilledForMemory = %t, want %t (%+v)", got, tc.want, f)
			}
		})
	}
	if stepKilledForMemory(buildprogress.New()) || stepKilledForMemory(nil) {
		t.Fatal("no failed step is no kill")
	}
}
