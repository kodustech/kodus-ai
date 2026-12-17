package buildprogress

import (
	"os"
	"strconv"
	"strings"
	"testing"
	"time"
)

// The plain progress of a one-line Go change on a warm state: the build
// context and the compile took the time, the module download was cached.
const goBuild = `#1 [internal] load build definition from Dockerfile
#1 transferring dockerfile: 1.02kB done
#1 DONE 0.1s

#2 [internal] load metadata for docker.io/library/golang:1.24
#2 DONE 1.4s

#5 [internal] load build context
#5 transferring context: 1.21GB 40.1s
#5 DONE 44.1s

#6 [build 2/6] COPY go.mod go.sum ./
#6 CACHED

#7 [build 3/6] RUN go mod download
#7 CACHED

#8 [build 5/6] RUN go build -o /out/grafana ./pkg/cmd/grafana
#8 0.512 go: downloading github.com/x/y v1.0.0
#9 [stage-1 2/3] RUN apk add --no-cache ca-certificates
#9 2.003 fetch https://dl-cdn.alpinelinux.org/alpine/v3.20/main
#8 [build 5/6] RUN go build -o /out/grafana ./pkg/cmd/grafana
#8 301.442 # github.com/grafana/grafana/pkg/api
#8 DONE 380.2s
#9 DONE 3.0s

#10 exporting to docker image format
#10 exporting layers 10.2s done
#10 DONE 25.3s
`

func feed(t *Tracker, out string) {
	for _, l := range strings.Split(out, "\n") {
		t.Line(l)
	}
}

func TestSummaryNamesTheSlowestStepsAndCountsTheCachedOnes(t *testing.T) {
	tr := New()
	feed(tr, goBuild)
	s := tr.Summary(3)
	if s.Steps != 8 || s.Cached != 2 || s.Done != 6 || s.Errored != 0 {
		t.Fatalf("counts: %+v", s)
	}
	want := []Step{
		{Name: "[build 5/6] RUN go build -o /out/grafana ./pkg/cmd/grafana", Ms: 380_200},
		{Name: "[internal] load build context", Ms: 44_100},
		{Name: "exporting to docker image format", Ms: 25_300},
	}
	if len(s.Slowest) != len(want) {
		t.Fatalf("slowest: %+v", s.Slowest)
	}
	for i := range want {
		if s.Slowest[i].Name != want[i].Name || s.Slowest[i].Ms != want[i].Ms || s.Slowest[i].Cached {
			t.Errorf("slowest[%d] = %+v, want %+v", i, s.Slowest[i], want[i])
		}
	}
}

// An interleaved step prints its name again when the output returns to
// it, and its output lines start with a timestamp: neither renames it.
func TestAStepKeepsTheNameOfItsFirstLine(t *testing.T) {
	tr := New()
	feed(tr, "#3 [a 1/2] RUN make\n#3 0.100 [b 1/1] RUN other\n#3 transferring: 2MB\n#3 [a 1/2] RUN make\n#3 DONE 2.0s\n")
	if s := tr.Summary(5); len(s.Slowest) != 1 || s.Slowest[0].Name != "[a 1/2] RUN make" || s.Slowest[0].Ms != 2_000 {
		t.Fatalf("%+v", s)
	}
}

func TestFailedAndCanceledStepsAreCountedNotRanked(t *testing.T) {
	tr := New()
	feed(tr, "#4 [build 4/6] RUN go test ./...\n#4 ERROR: process \"/bin/sh -c go test ./...\" did not complete successfully: exit code: 1\n#5 [stage-1 1/1] COPY . .\n#5 CANCELED\n")
	s := tr.Summary(5)
	if s.Errored != 1 || s.Canceled != 1 || len(s.Slowest) != 0 {
		t.Fatalf("%+v", s)
	}
}

func TestLinesThatAreNotProgressAreIgnored(t *testing.T) {
	tr := New()
	feed(tr, "kodus: api built in 50s\n\n#x not a step\n# comment\nDONE 3.0s\n")
	if s := tr.Summary(5); s.Steps != 0 {
		t.Fatalf("%+v", s)
	}
}

func TestAStepWithoutAHeaderIsNamedByItsNumber(t *testing.T) {
	tr := New()
	tr.Line("#12 DONE 1.5s")
	if s := tr.Summary(1); s.Slowest[0].Name != "#12" || s.Slowest[0].Ms != 1_500 {
		t.Fatalf("%+v", s)
	}
}

// What a Dockerfile line carries stays out of the log: a token, a secret
// assigned in a RUN, and anything past MaxName.
func TestNamesAreRedactedAndBounded(t *testing.T) {
	tr := New()
	tr.Line("#1 [build 1/2] RUN GITHUB_TOKEN=ghp_0123456789abcdefghijABCDEFGHIJ012345 DB_PASSWORD='hunter2' make")
	tr.Line("#1 DONE 1.0s")
	tr.Line("#2 [build 2/2] RUN " + strings.Repeat("é", MaxName))
	tr.Line("#2 DONE 0.5s")
	s := tr.Summary(2)
	name := s.Slowest[0].Name
	if strings.Contains(name, "ghp_") || strings.Contains(name, "hunter2") || !strings.Contains(name, "DB_PASSWORD=[redacted]") {
		t.Fatalf("name kept a secret: %q", name)
	}
	if long := s.Slowest[1].Name; len(long) > MaxName || !strings.HasPrefix(long, "[build 2/2] RUN é") {
		t.Fatalf("long name: %d bytes %q", len(long), long)
	}
}

func TestATrackerKeepsAtMostMaxSteps(t *testing.T) {
	tr := New()
	for i := 1; i <= MaxSteps+50; i++ {
		tr.Line("#" + strconv.Itoa(i) + " step")
		tr.Line("#" + strconv.Itoa(i) + " DONE 0.1s")
	}
	if s := tr.Summary(-1); s.Steps != MaxSteps || len(s.Slowest) != MaxSteps {
		t.Fatalf("steps: %d slowest: %d", s.Steps, len(s.Slowest))
	}
}

// A failed npm install: the lines that say why come out of the step's
// output, in the order it printed them; the docker command around the build
// used to be all the error had.
func TestFailureKeepsTheLinesOfTheFailedStepInOrder(t *testing.T) {
	tr := New()
	feed(tr, `#6 [deps 3/5] RUN --mount=type=cache,target=/root/.npm npm ci
#6 0.812 npm WARN deprecated inflight@1.0.6
#6 12.101 npm ERR! code ENOTFOUND
#6 12.102 npm ERR! syscall getaddrinfo
#6 12.103 npm ERR! errno ENOTFOUND
#6 12.104 npm ERR! network request to https://registry.npmjs.org/x failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org
#6 12.200 npm ERR! A complete log of this run can be found in: /root/.npm/_logs/debug.log
#6 ERROR: process "/bin/sh -c npm ci" did not complete successfully: exit code: 1
#7 [app 2/2] COPY . .
#7 CANCELED
error: failed to solve: process "/bin/sh -c npm ci" did not complete successfully: exit code: 1
`)
	f, ok := tr.Failure()
	if !ok || f.Step != "[deps 3/5] RUN --mount=type=cache,target=/root/.npm npm ci" || !f.ProcessExit || !f.CacheMount {
		t.Fatalf("failure %+v", f)
	}
	// Everything the step printed fits the tail: each line once, in order, then BuildKit's own.
	if len(f.Lines) != 7 || f.Lines[0] != "npm WARN deprecated inflight@1.0.6" || f.Lines[1] != "npm ERR! code ENOTFOUND" || !strings.HasPrefix(f.Lines[6], "ERROR: process") {
		t.Fatalf("lines %q", f.Lines)
	}
	if !tr.SolveFailed() {
		t.Fatal("the solve failure was not seen")
	}
}

// A step whose output says nothing that reads as an error still names its
// last lines, so the failure has some text of its own.
func TestFailureNamesTheStepsLastLines(t *testing.T) {
	tr := New()
	tr.Line("#3 [b 1/1] RUN ./build.sh")
	for i := range MaxTailLines + 10 {
		tr.Line("#3 1.00" + strconv.Itoa(i) + " step " + strconv.Itoa(i))
	}
	tr.Line("#3 ERROR: process \"/bin/sh -c ./build.sh\" did not complete successfully: exit code: 2")
	f, ok := tr.Failure()
	if !ok || len(f.Lines) != MaxTailLines+1 || f.Lines[0] != "step 10" || f.Lines[MaxTailLines-1] != "step "+strconv.Itoa(MaxTailLines+9) || f.CacheMount {
		t.Fatalf("%+v", f)
	}
}

// A compiler prints its errors and then a long summary: the first error lines
// that scrolled out of the last lines come first, the tail after them, no line twice.
func TestFailureKeepsTheFirstErrorsThatScrolledOutOfTheTail(t *testing.T) {
	tr := New()
	tr.Line("#4 [build 1/1] RUN npm run build")
	tr.Line("#4 5.000 src/a.ts(1,1): error TS2322: Type 'string' is not assignable to type 'number'.")
	for i := range MaxTailLines + 5 {
		tr.Line("#4 6.00" + strconv.Itoa(i) + " detail " + strconv.Itoa(i))
	}
	tr.Line("#4 ERROR: process \"/bin/sh -c npm run build\" did not complete successfully: exit code: 2")
	f, _ := tr.Failure()
	if len(f.Lines) != MaxTailLines+2 || !strings.Contains(f.Lines[0], "error TS2322") || f.Lines[1] != "detail 5" {
		t.Fatalf("%d lines, first %q, second %q", len(f.Lines), f.Lines[0], f.Lines[1])
	}
}

// What a step printed is redacted and bounded, line by line and in number.
func TestFailureLinesAreRedactedAndBounded(t *testing.T) {
	tr := New()
	tr.Line("#2 [a 1/1] RUN make")
	tr.Line("#2 0.100 error: DB_PASSWORD=hunter2 ghp_0123456789abcdefghijABCDEFGHIJ012345 " + strings.Repeat("x", 2*MaxLine))
	for range 3 * MaxErrorLines {
		tr.Line("#2 0.200 error: again")
	}
	tr.Line("#2 ERROR: failed")
	f, _ := tr.Failure()
	// All 25 printed lines fit the tail, so none is told twice; the first was cut to MaxLine.
	if len(f.Lines) != 3*MaxErrorLines+2 || f.ProcessExit {
		t.Fatalf("%d lines, exit %v", len(f.Lines), f.ProcessExit)
	}
	if l := f.Lines[0]; strings.Contains(l, "hunter2") || strings.Contains(l, "ghp_") || len(l) > MaxLine {
		t.Fatalf("kept %q", l)
	}
}

// The observed case: the builder ended with steps still running and none
// reported failed: no Failure, and no solve failure, so the cell can tell it
// from the code's.
func TestABuilderThatDiesLeavesNoFailure(t *testing.T) {
	tr := New()
	feed(tr, "#7 [base 3/9] RUN apt-get update && apt-get install -y build-essential\n#7 4.200 Get:1 http://deb.debian.org/debian bookworm InRelease\n")
	if _, ok := tr.Failure(); ok || tr.SolveFailed() {
		t.Fatal("a builder that died was read as a failed step")
	}
}

func TestErrorLinesAreTheOnesThatSayWhy(t *testing.T) {
	for _, l := range []string{
		"npm ERR! code E404", "ERR_PNPM_FETCH_404  GET https://registry.npmjs.org/x: Not Found", "gyp ERR! stack Error: not found: make",
		"getaddrinfo EAI_AGAIN registry.npmjs.org", "E: Unable to locate package libfoo", "error: linker `cc` not found", "Err:1 http://deb.debian.org bookworm InRelease",
		"fatal: unable to access 'https://github.com/x/y/'", "go: github.com/x/y@v1.0.0: reading https://proxy.golang.org: 403 Forbidden: failed",
	} {
		if !errorLine.MatchString(l) {
			t.Errorf("not an error line: %q", l)
		}
	}
	for _, l := range []string{"npm WARN deprecated inflight@1.0.6", "Setting up everything (1.2.3) ...", "Get:1 http://deb.debian.org/debian bookworm InRelease", "added 812 packages in 30s"} {
		if errorLine.MatchString(l) {
			t.Errorf("an error line: %q", l)
		}
	}
}

// A builder that stops printing between steps hangs on the cell's side (a
// host disk that stalled under it, on dev): no step of the project is
// running. One that goes quiet inside a project step (a RUN, a COPY) is the
// project's build.
func TestATrackerSaysWhenAProjectStepIsRunning(t *testing.T) {
	now := time.Date(2026, 11, 25, 19, 37, 38, 0, time.UTC)
	tr := NewAt(func() time.Time { return now })
	if !tr.LastLine().IsZero() || tr.ProjectStepRunning() {
		t.Fatal("a tracker that read nothing has a last line or a running step")
	}
	for _, l := range []string{
		"#1 [internal] load build definition from Dockerfile",
		"#1 DONE 0.0s",
		"#3 docker-image://docker.io/docker/dockerfile:1@sha256:572cebbc",
		"#3 CACHED",
	} {
		tr.Line(l)
	}
	if tr.ProjectStepRunning() || !tr.LastLine().Equal(now) {
		t.Fatalf("between steps: running=%v last=%v", tr.ProjectStepRunning(), tr.LastLine())
	}
	now = now.Add(time.Minute)
	tr.Line("#4 [internal] load metadata for docker.io/library/node:22-bookworm-slim")
	if tr.ProjectStepRunning() {
		t.Fatal("BuildKit's own step read as the project's")
	}
	tr.Line("#4 DONE 0.4s")
	tr.Line("#8 [deps 2/15] RUN apt-get update && apt-get install -y openssl ca-certificates")
	if !tr.ProjectStepRunning() || !tr.LastLine().Equal(now) {
		t.Fatal("a running RUN of the project is not read as one")
	}
	tr.Line("#8 7.075 Setting up openssl (3.0.22-1~deb12u2) ...")
	tr.Line("#8 ERROR: process did not complete successfully: exit code: 100")
	if tr.ProjectStepRunning() {
		t.Fatal("a failed step still reads as running")
	}
}

// A RUN whose command reports a segfault among its lines (a dpkg script under
// gVisor, the RUN itself exiting 100) is a segfault; one that only failed is not.
func TestFailureSaysTheStepsCommandSegfaulted(t *testing.T) {
	for _, tc := range []struct {
		name  string
		lines []string
		want  bool
	}{
		{"shell says so", []string{"#8 21.32 Segmentation fault"}, true},
		{"core dumped", []string{"#8 3.1 /bin/sh: line 1:    42 Segmentation fault      (core dumped) node build.js"}, true},
		{"dpkg's script", []string{"#8 21.41  installed ca-certificates package post-installation script subprocess returned error exit status 139"}, true},
		{"a plain failure", []string{"#8 2.0 npm ERR! code ELIFECYCLE", "#8 2.0 npm ERR! exit status 1"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tr := New()
			tr.Line("#8 [deps 2/15] RUN apt-get install -y ca-certificates")
			for _, l := range tc.lines {
				tr.Line(l)
			}
			tr.Line(`#8 ERROR: process "/bin/sh -c apt-get install -y ca-certificates" did not complete successfully: exit code: 100`)
			f, ok := tr.Failure()
			if !ok || f.Segfaulted != tc.want || f.ExitCode != 100 {
				t.Fatalf("%+v", f)
			}
		})
	}
}

// A "Killed" line is the OOM killer's mark only when the step did not send
// SIGKILL itself: a test step that kill -9s the server it started, then fails
// on its own, is the project's failure, not a machine too small.
func TestFailureSaysTheStepsCommandWasKilled(t *testing.T) {
	for _, tc := range []struct {
		name, run, line string
		want            bool
	}{
		{"shell says so", "RUN pnpm build", "#8 52.70 Killed", true},
		{"bash's job line", "RUN pnpm build", "#8 3.1 /bin/sh: line 1:    42 Killed      node build.js", true},
		{"a runner's words", "RUN pnpm build", "#8 9.0 Error: command failed with signal SIGKILL", true},
		{"a plain failure", "RUN pnpm build", "#8 2.0 npm ERR! exit status 1", false},
		{"kill -9 of its own server", "RUN node server.js & PID=$!; npm test; kill -9 $PID", "#8 3.1 /bin/sh: line 1:    42 Killed      node server.js", false},
		{"pkill -KILL", "RUN pkill -KILL -f server; exit 1", "#8 3.1 Killed", false},
		{"timeout -s KILL", "RUN timeout -s KILL 60 npm test", "#8 60.1 Killed", false},
		{"kill --signal=SIGKILL", "RUN kill --signal=SIGKILL 1; false", "#8 3.1 Killed", false},
		{"a plain kill is no SIGKILL", "RUN kill $PID; pnpm build", "#8 52.70 Killed", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tr := New()
			tr.Line("#8 [build 4/6] " + tc.run)
			tr.Line(tc.line)
			tr.Line(`#8 ERROR: process "/bin/sh -c pnpm build" did not complete successfully: exit code: 1`)
			f, ok := tr.Failure()
			if !ok || f.Killed != tc.want || f.ExitCode != 1 {
				t.Fatalf("%+v", f)
			}
		})
	}
}

// A failed RUN's exit status is what BuildKit's error line says; a step that
// did not exit has none.
func TestFailureCarriesTheExitCodeOfTheStepsCommand(t *testing.T) {
	for _, tc := range []struct {
		name, line string
		want       int
		exited     bool
	}{
		{"segfault", `#4 ERROR: process "/bin/sh -c apt-get update" did not complete successfully: exit code: 139`, 139, true},
		{"plain", `#4 ERROR: process "/bin/sh -c make" did not complete successfully: exit code: 2`, 2, true},
		{"not a process", `#4 ERROR: failed to compute cache key: not found`, 0, false},
		{"words in the command", `#4 ERROR: process "/bin/sh -c echo exit code: 139; false" did not complete successfully: exit code: 1`, 1, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tr := New()
			tr.Line("#4 [a 1/1] RUN something")
			tr.Line(tc.line)
			f, ok := tr.Failure()
			if !ok || f.ExitCode != tc.want || f.ProcessExit != tc.exited {
				t.Fatalf("%+v", f)
			}
		})
	}
}

// A big image's export prints nothing while it writes its layers (17 minutes on
// a design partner's monorepo): the cell's watchdog must be able to tell that
// step from a builder that hung between BuildKit's own steps.
func TestATrackerSaysWhenTheExportIsRunning(t *testing.T) {
	tr := New()
	tr.Line("#9 [api 5/5] COPY . .")
	tr.Line("#9 DONE 1.0s")
	if tr.ExportRunning() {
		t.Fatal("a finished project step read as the export")
	}
	tr.Line("#10 exporting to image")
	tr.Line("#10 exporting layers")
	if !tr.ExportRunning() {
		t.Fatal("a running export is not read as one")
	}
	tr.Line("#10 exporting layers 1021.4s done")
	tr.Line("#10 DONE 1024.0s")
	if tr.ExportRunning() {
		t.Fatal("a finished export is still running")
	}
}

// A step of a Dockerfile whose stage has no name ("[2/5] RUN ...") or that
// names a platform, and a RUN that mounts a build cache, are the project's
// steps: their silence is the project's.
func TestATrackerReadsUnnamedStageAndCacheMountStepsAsTheProjects(t *testing.T) {
	for _, name := range []string{"[2/5] RUN npm install", "[linux/amd64 build 2/5] RUN npm ci", "[build 2/5] RUN npm ci"} {
		tr := New()
		tr.Line("#8 " + name)
		if !tr.ProjectStepRunning() {
			t.Errorf("a running step named %q is not read as the project's", name)
		}
		tr.Line("#8 DONE 1.0s")
		if tr.ProjectStepRunning() {
			t.Errorf("a finished step named %q still reads as running", name)
		}
	}
	tr := New()
	tr.Line("#9 RUN --mount=type=cache,target=/root/.npm npm ci")
	if !tr.ProjectStepRunning() {
		t.Error("a running step that mounts a build cache is not read as the project's")
	}
	tr = New()
	tr.Line("#1 [internal] load metadata for docker.io/library/node:22")
	if tr.ProjectStepRunning() {
		t.Error("BuildKit's own step read as the project's")
	}
}

// The tarball the export made is loaded without a line as well, and the cache
// is prepared for export the same way: known long phases, like the export.
func TestATrackerReadsTheTarballAndCacheExportStepsAsLongPhases(t *testing.T) {
	for _, name := range []string{"sending tarball", "unpacking to docker.io/library/app:latest", "preparing build cache for export", "exporting to oci image format"} {
		tr := New()
		tr.Line("#12 " + name)
		if !tr.ExportRunning() {
			t.Errorf("a running %q is not read as a long phase", name)
		}
	}
	tr := New()
	tr.Line("#2 [internal] load .dockerignore")
	if tr.ExportRunning() {
		t.Error("a short step of BuildKit read as a long phase")
	}
}

// BuildKit pads a step's number to the width of the step count: the first nine
// steps of a 13-step Dockerfile read "[stage-0  2/13] RUN ..." with two spaces.
// A RUN there (an apt-get install with no output for minutes) is the project's
// step, not a builder that hung between BuildKit's own. The transcript is
// recorded from a live build of a monorepo's Dockerfile, with names removed.
func TestATrackerReadsPaddedStepNumbersAsTheProjects(t *testing.T) {
	raw, err := os.ReadFile("testdata/node-padded-steps.txt")
	if err != nil {
		t.Fatal(err)
	}
	tr := New()
	sawApt := false
	for _, line := range strings.Split(string(raw), "\n") {
		tr.Line(line)
		if strings.HasPrefix(line, "#6 764.1") {
			sawApt = true
			if !tr.ProjectStepRunning() {
				t.Fatal("the apt-get step of a padded step number is not read as the project's while it runs")
			}
		}
		if strings.HasPrefix(line, "#6 DONE") && tr.ProjectStepRunning() {
			t.Fatal("a finished padded step still reads as running")
		}
	}
	if !sawApt {
		t.Fatal("transcript lost its apt-get lines")
	}
	for _, name := range []string{"[stage-0  2/13] RUN apt-get update", "[ 2/13] RUN apt-get update", "[stage-0 10/13] RUN x", "[linux/amd64 build  2/13] RUN x"} {
		tr := New()
		tr.Line("#6 " + name)
		if !tr.ProjectStepRunning() {
			t.Errorf("a running step named %q is not read as the project's", name)
		}
	}
	tr = New()
	tr.Line("#5 [internal] load build context")
	if tr.ProjectStepRunning() {
		t.Error("BuildKit's own step read as the project's")
	}
}

// The environment's first build imports a cache that is not there yet:
// BuildKit prints ERROR for that step and goes on. The failure is the step
// that failed after it, the export's push (template build, 2026-12-02).
func TestACacheImportThatFindsNothingIsNotTheFailure(t *testing.T) {
	tr := New()
	feed(tr, `#3 importing cache manifest from registry.example/kodus-ci/o-1/e-2/cache:s-3
#3 ERROR: failed to configure registry cache importer: registry.example/kodus-ci/o-1/e-2/cache:s-3: not found
#8 [app 4/9] RUN npm install --no-audit --no-fund --ignore-scripts
#8 DONE 179.3s
#19 exporting to image
#19 pushing layers
#19 934.7 error: failed to copy: write tcp 10.0.0.9:57232->10.0.0.8:5000: write: broken pipe
#19 ERROR: failed to push 10.0.0.8:5000/kodus/app:tag: failed to copy: write: no route to host
error: failed to solve: failed to push 10.0.0.8:5000/kodus/app:tag: failed to copy: write: no route to host
`)
	f, ok := tr.Failure()
	if !ok || f.Step != "exporting to image" {
		t.Fatalf("failure %+v", f)
	}
	if s := tr.Summary(5); s.Errored != 1 {
		t.Fatalf("errored steps: the push only, not the cache miss: %+v", s)
	}
}

// A build whose only ERROR is the cache import's ran: no failure.
func TestABuildWhoseCacheImportMissedHasNoFailure(t *testing.T) {
	tr := New()
	feed(tr, `#3 importing cache manifest from registry.example/cache:s-3
#3 ERROR: failed to configure registry cache importer: registry.example/cache:s-3: not found
#8 [app 2/2] RUN true
#8 DONE 0.4s
`)
	if f, ok := tr.Failure(); ok {
		t.Fatalf("failure %+v", f)
	}
}

// A RUN whose parent layers come from an imported cache: BuildKit prints DONE,
// re-prints the step and unpacks the next layer in silence. The step is running
// again until its next DONE (dev 2026-12-02: a setup stopped as builder_failed
// after 5 min of that silence).
// A step CACHED from an imported cache unpacks its layers later, for the step
// that needs them, under its own number: running until its next end, or the
// stall watch reads the silence of a long unpack as a builder that hung (dev
// 2026-12-02: "printed nothing for 5m7s outside the project's steps").
func TestACachedStepThatUnpacksItsLayersLaterIsRunning(t *testing.T) {
	tr := New()
	feed(tr, `#11 [stage-0  6/13] RUN --mount=type=cache,target=/root/.npm npm install
#11 CACHED
`)
	if tr.ProjectStepRunning() {
		t.Fatal("a cached step that printed nothing more was read as running")
	}
	feed(tr, `#11 sha256:aaa 433.06MB / 1.24GB 101.6s
#11 extracting sha256:bbb
#11 extracting sha256:bbb 4.1s done
#11 DONE 137.7s
#11 [stage-0  6/13] RUN --mount=type=cache,target=/root/.npm npm install
#11 extracting sha256:ccc
#11 extracting sha256:ccc 14.6s done
`)
	if !tr.ProjectStepRunning() {
		t.Fatal("the cached step unpacking its layers was read as finished")
	}
	feed(tr, "#11 DONE 180.2s\n")
	if tr.ProjectStepRunning() {
		t.Fatal("the step is still running after its last DONE")
	}
	if sum := tr.Summary(5); sum.Cached != 1 || sum.Done != 0 || len(sum.Slowest) != 0 {
		t.Fatalf("a cached step that unpacked later counts as cached, not as a step that ran: %+v", sum)
	}
}

// A failed or canceled step that prints again stays ended.
func TestAFailedStepThatPrintsAgainStaysEnded(t *testing.T) {
	tr := New()
	feed(tr, `#7 [stage-0  3/13] RUN npm ci
#7 ERROR: process "/bin/sh -c npm ci" did not complete successfully: exit code: 1
#7 [stage-0  3/13] RUN npm ci
`)
	if tr.ProjectStepRunning() {
		t.Fatal("a failed step was read as running again")
	}
}

func TestAStepPrintedAgainAfterItsDoneIsRunningAgain(t *testing.T) {
	tr := New()
	feed(tr, `#11 [stage-0  6/13] RUN --mount=type=cache,target=/root/.npm npm install
#11 extracting sha256:aaa
#11 extracting sha256:aaa 2.5s done
#11 DONE 31.9s
#11 [stage-0  6/13] RUN --mount=type=cache,target=/root/.npm npm install
#11 extracting sha256:bbb
`)
	if !tr.ProjectStepRunning() {
		t.Fatal("the step unpacking its next layer was read as finished")
	}
	feed(tr, "#11 DONE 47.0s\n")
	if tr.ProjectStepRunning() {
		t.Fatal("the step is still running after its last DONE")
	}
}

// A cache import that failed for another reason than a missing cache keeps the
// line that said why: a Run reported "error" with nothing else (dev 2026-12-05),
// so the cause could not be read.
func TestACacheImportThatFailedKeepsWhy(t *testing.T) {
	tr := New()
	feed(tr, `#3 importing cache manifest from registry.example/cache:s-3
#3 ERROR: failed to configure registry cache importer: unexpected status from GET request: 401 Unauthorized
#8 [app 2/2] RUN true
#8 DONE 0.4s
`)
	if got := tr.CacheImport(); got != ImportFailed {
		t.Fatalf("outcome %v", got)
	}
	if why := tr.CacheImportError(); !strings.Contains(why, "401 unauthorized") {
		t.Fatalf("why %q", why)
	}
	miss := New()
	feed(miss, `#3 importing cache manifest from registry.example/cache:s-3
#3 ERROR: failed to configure registry cache importer: registry.example/cache:s-3: not found
`)
	if why := miss.CacheImportError(); why != "" {
		t.Fatalf("a missing cache is not an error: %q", why)
	}
}
