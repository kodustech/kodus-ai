package dockergvisor

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/clock"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/compose/sandbox"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/dockercli"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
)

func failedRun(code string) []string {
	return []string{
		"#7 [stage 2/4] RUN apt-get update",
		"#7 ERROR: process \"/bin/sh -c apt-get update\" did not complete successfully: exit code: " + code,
	}
}

func buildWithLogs(t *testing.T, d *Driver, claim string) (string, error) {
	t.Helper()
	var logs bytes.Buffer
	d.cfg.Log = slog.New(slog.NewJSONHandler(&logs, nil))
	_, _, err := d.build(context.Background(), machine(claim, bakeEnv), []sandbox.Build{{Service: "api", Context: project(t), Dockerfile: "Dockerfile"}}, "net", "resolv", bakeSubnet, nil, nil)
	return logs.String(), err
}

// A RUN step that dies with SIGSEGV (exit 139) under gVisor builds again
// once, and the second try is the build's result.
func TestABuildWhoseRunStepSegfaultsRunsAgainOnce(t *testing.T) {
	d, docker := bakeDriver(t)
	docker.buildOutput = failedRun("139")
	n := 0
	docker.duringBuild = func(dockercli.BuildRun) {
		n++
		docker.buildErr = nil
		if n == 1 {
			docker.buildErr = errors.New("failed to solve: process did not complete successfully: exit code: 139")
		}
	}
	logs, err := buildWithLogs(t, d, "claim-1")
	if err != nil {
		t.Fatalf("a build that passed on its second try failed: %v", err)
	}
	if n != 2 {
		t.Fatalf("built %d times, want 2", n)
	}
	if !strings.Contains(logs, `"msg":"build.retry"`) || !strings.Contains(logs, `"reason":"segfault"`) {
		t.Fatalf("no build.retry reason=segfault in the log: %s", logs)
	}
}

// dev, 2026-11-26: update-ca-certificates segfaulted under gVisor inside an
// apt-get install; dpkg turned the 139 into its own failure and the RUN exited
// 100. The step's output names the segfault, so it builds once more too.
func TestARunStepWhoseCommandSaysItSegfaultedRunsAgainOnce(t *testing.T) {
	d, docker := bakeDriver(t)
	docker.buildOutput = []string{
		"#8 [deps 2/15] RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates",
		"#8 19.92 Updating certificates in /etc/ssl/certs...",
		"#8 21.32 Segmentation fault",
		"#8 21.41 dpkg: error processing package ca-certificates (--configure):",
		"#8 21.41  installed ca-certificates package post-installation script subprocess returned error exit status 139",
		"#8 21.75 E: Sub-process /usr/bin/dpkg returned an error code (1)",
		"#8 ERROR: process \"/bin/sh -c apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates\" did not complete successfully: exit code: 100",
	}
	n := 0
	docker.duringBuild = func(dockercli.BuildRun) {
		n++
		docker.buildErr = nil
		if n == 1 {
			docker.buildErr = errors.New("failed to solve: process did not complete successfully: exit code: 100")
		}
	}
	logs, err := buildWithLogs(t, d, "claim-1")
	if err != nil {
		t.Fatalf("a build that passed on its second try failed: %v", err)
	}
	if n != 2 || !strings.Contains(logs, `"reason":"segfault"`) {
		t.Fatalf("built %d times (want 2), log %s", n, logs)
	}
}

// A segfault that stays is the build's failure after one more try, never a loop.
func TestASegfaultThatRepeatsFailsAfterOneRetry(t *testing.T) {
	d, docker := bakeDriver(t)
	docker.buildOutput = failedRun("139")
	docker.buildErr = errors.New("failed to solve: process did not complete successfully: exit code: 139")
	_, err := buildWithLogs(t, d, "claim-1")
	if err == nil {
		t.Fatal("a build that segfaulted twice was accepted")
	}
	if len(docker.builds) != 2 {
		t.Fatalf("built %d times, want 2", len(docker.builds))
	}
}

// A real failing command is the code's: any other status runs once.
func TestAFailingRunStepOtherThanASegfaultIsNotRetried(t *testing.T) {
	for _, code := range []string{"1", "2", "137", "138", "140"} {
		d, docker := bakeDriver(t)
		docker.buildOutput = failedRun(code)
		docker.buildErr = errors.New("failed to solve: process did not complete successfully: exit code: " + code)
		logs, err := buildWithLogs(t, d, "claim-1")
		if err == nil || len(docker.builds) != 1 || strings.Contains(logs, "build.retry") {
			t.Fatalf("exit %s: err %v, %d builds, log %s; want one build and no retry", code, err, len(docker.builds), logs)
		}
	}
}

// aloneProbe is a Docker whose build of the service "app" is killed at its
// memory limit while another build runs beside it, and succeeds alone.
type aloneProbe struct {
	*memDocker
	mu       sync.Mutex
	running  int
	started  int
	runsOf   map[string][]int // service -> builds running (itself included) at each try
	memories map[string][]string
}

func (p *aloneProbe) RunBuild(ctx context.Context, b dockercli.BuildRun) error {
	svc := serviceOf(b)
	p.mu.Lock()
	p.running++
	first := len(p.runsOf[svc]) == 0
	p.runsOf[svc] = append(p.runsOf[svc], 0)
	if first {
		p.started++
	}
	p.mu.Unlock()
	defer func() {
		p.mu.Lock()
		p.running--
		p.mu.Unlock()
	}()
	// Hold every first try until both have started: they then ran together,
	// whatever the order they end in.
	for range 5000 {
		p.mu.Lock()
		ready := !first || p.started >= 2
		p.mu.Unlock()
		if ready {
			break
		}
		time.Sleep(2 * time.Millisecond)
	}
	p.mu.Lock()
	seen := p.running
	if first {
		seen = 2
	}
	p.runsOf[svc][len(p.runsOf[svc])-1] = seen
	p.memories[svc] = append(p.memories[svc], b.MemLimit)
	p.mu.Unlock()
	if svc == "app" && seen > 1 {
		return &dockercli.ExitError{Command: "docker run --rm", Code: dockercli.ExitKilled}
	}
	return p.memDocker.RunBuild(ctx, b)
}

// A build killed for memory in a lane beside others runs once more with the
// claim to itself; if that passes the claim passes.
func TestABuildKilledForMemoryBesideOthersRunsOnceMoreAlone(t *testing.T) {
	d, docker := bakeDriver(t)
	d.cfg.MaxBuilds = 8
	p := &aloneProbe{memDocker: docker, runsOf: map[string][]int{}, memories: map[string][]string{}}
	d.d = p
	ref := machine("claim-pr", bakeEnv)
	d.mu.Lock()
	d.machineLocked(ref.MachineID).size = driver.ClaimSize{MemoryMB: 32768, CPUs: 8}
	d.mu.Unlock()
	var logs bytes.Buffer
	d.cfg.Log = slog.New(slog.NewJSONHandler(&logs, nil))
	built, _, err := d.build(context.Background(), ref, distinctBuilds(t, "api", "app"), "net", "resolv", bakeSubnet, nil, nil)
	if err != nil {
		t.Fatalf("a build that passed alone failed: %v", err)
	}
	if len(built) != 2 {
		t.Fatalf("built %v", built)
	}
	app := p.runsOf["app"]
	if len(app) != 2 || app[0] != 2 || app[1] != 1 {
		t.Fatalf("app's builds saw %v running (itself included), want [2 1]: beside another, then alone", app)
	}
	if len(p.runsOf["api"]) != 1 {
		t.Fatalf("api built %d times, want 1", len(p.runsOf["api"]))
	}
	mem := p.memories["app"]
	if len(mem) != 2 || mem[0] == mem[1] {
		t.Fatalf("app's memory %v: the retry alone should get the claim's whole share, not a lane's", mem)
	}
	if !strings.Contains(logs.String(), `"reason":"oom_in_lane"`) {
		t.Fatalf("no build.retry reason=oom_in_lane in the log: %s", logs.String())
	}
}

// A build killed for memory with no other build beside it already had the
// whole claim: it fails as out of memory, without a second try.
func TestABuildKilledForMemoryAloneIsNotRetried(t *testing.T) {
	d, docker := bakeDriver(t)
	docker.buildErr = &dockercli.ExitError{Command: "docker run --rm", Code: dockercli.ExitKilled}
	_, _, err := d.build(context.Background(), machine("claim-1", bakeEnv), []sandbox.Build{{Service: "api", Context: project(t), Dockerfile: "Dockerfile"}}, "net", "resolv", bakeSubnet, nil, nil)
	if !errors.Is(err, driver.ErrOutOfMemory) || len(docker.builds) != 1 {
		t.Fatalf("err %v after %d builds, want out of memory after one", err, len(docker.builds))
	}
}

// Still out of memory when alone is the claim's failure, after exactly one retry.
func TestABuildThatIsKilledForMemoryAloneAsWellFailsOutOfMemory(t *testing.T) {
	d, g, ref := parallelDriver(t)
	g.fail = map[string]error{"app": &dockercli.ExitError{Command: "docker run --rm", Code: dockercli.ExitKilled}}
	_, _, err := d.build(context.Background(), ref, distinctBuilds(t, "api", "app"), "net", "resolv", bakeSubnet, nil, nil)
	if !errors.Is(err, driver.ErrOutOfMemory) {
		t.Fatalf("err %v, want out of memory", err)
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	apps := 0
	for _, r := range g.runs {
		if serviceOf(r) == "app" {
			apps++
		}
	}
	if apps != 2 || len(g.runs) != 3 {
		t.Fatalf("%d builds of app in %d, want 2 (its try and one retry) in 3", apps, len(g.runs))
	}
}

const usernsStderr = "could not connect to unix:///run/user/1000/buildkit/buildkitd.sock after 10 trials\n" +
	"[rootlesskit:parent] error: failed to setup UID/GID map: newuidmap 22 [0 1000 1 1 100000 65536] failed: newuidmap: Could not set caps"

// dev, 2026-12-04: rootlesskit could not map the builder's user namespace on
// hosts whose cell had started under a minute before. The build waits and
// runs once more, and the log carries what the host showed.
func TestABuilderThatCouldNotMapItsUserNamespaceRunsAgainOnceAfterAWait(t *testing.T) {
	d, docker := bakeDriver(t)
	start := time.Date(2026, 12, 4, 19, 7, 0, 0, time.UTC)
	fake := clock.NewFake(start)
	d.clock = fake
	d.hooksForTest().kernelLog = func(context.Context) ([]byte, error) { return []byte("XFS (loop0): Starting recovery"), nil }
	n := 0
	docker.duringBuild = func(dockercli.BuildRun) {
		n++
		docker.buildErr = nil
		if n == 1 {
			docker.buildErr = &dockercli.ExitError{Command: "docker run", Code: 1, Stderr: usernsStderr}
		}
	}
	logs, err := buildWithLogs(t, d, "claim-1")
	if err != nil {
		t.Fatalf("a build that passed on its second try failed: %v", err)
	}
	if n != 2 {
		t.Fatalf("built %d times, want 2", n)
	}
	if !strings.Contains(logs, `"reason":"userns_map"`) || !strings.Contains(logs, "XFS (loop0): Starting recovery") {
		t.Fatalf("no build.retry reason=userns_map with the kernel's lines in the log: %s", logs)
	}
	if waited := fake.Now().Sub(start); waited < usernsRetryWait {
		t.Fatalf("the second try started %s after the first, want at least %s", waited, usernsRetryWait)
	}
}

// A user namespace that stays unmappable fails the build after one more try.
func TestABuilderThatNeverMapsItsUserNamespaceFailsAfterOneRetry(t *testing.T) {
	d, docker := bakeDriver(t)
	d.clock = clock.NewFake(time.Date(2026, 12, 4, 19, 7, 0, 0, time.UTC))
	d.hooksForTest().kernelLog = func(context.Context) ([]byte, error) { return nil, nil }
	docker.buildErr = &dockercli.ExitError{Command: "docker run", Code: 1, Stderr: usernsStderr}
	_, err := buildWithLogs(t, d, "claim-1")
	if err == nil || !errors.Is(err, driver.ErrBuilderFailed) {
		t.Fatalf("err %v, want the platform's builder failure", err)
	}
	if len(docker.builds) != 2 {
		t.Fatalf("built %d times, want 2", len(docker.builds))
	}
}

// prod 2026-12-16: a webpack process inside the builder was killed for memory,
// the shell printed "Killed" and the RUN exited 1 while the builder lived on.
// It used to fail as the project's own build (compose_up); it is a build out
// of memory now, saying the memory the build had.
func TestABuildWhoseStepProcessIsKilledFailsOutOfMemory(t *testing.T) {
	d, docker := bakeDriver(t)
	ref := machine("claim-1", bakeEnv)
	d.mu.Lock()
	d.machineLocked(ref.MachineID).size = driver.ClaimSize{MemoryMB: 8192, CPUs: 2}
	d.mu.Unlock()
	docker.buildOutput = []string{
		"#19 [api build 7/9] RUN pnpm run build:apps",
		"#19 52.70 Killed",
		"#19 52.81  ELIFECYCLE  Command failed with exit code 1.",
		`#19 ERROR: process "/bin/sh -c pnpm run build:apps" did not complete successfully: exit code: 1`,
	}
	docker.buildErr = errors.New("failed to solve: process did not complete successfully: exit code: 1")
	_, _, err := d.build(context.Background(), ref, []sandbox.Build{{Service: "api", Context: project(t), Dockerfile: "Dockerfile"}}, "net", "resolv", bakeSubnet, nil, nil)
	var oom *driver.BuildOOMError
	if !errors.As(err, &oom) || !errors.Is(err, driver.ErrOutOfMemory) {
		t.Fatalf("err %v, want a build out of memory", err)
	}
	if oom.Service != "api" || oom.Limit != "8192m" || !strings.Contains(err.Error(), "passed 8192m") {
		t.Fatalf("service %q limit %q, message %q", oom.Service, oom.Limit, err)
	}
	if len(docker.builds) != 1 {
		t.Fatalf("built %d times alone, want 1", len(docker.builds))
	}
}

// lostExportingCache is what a builder prints up to its death while it writes
// the cache: the image's layers are pushed and no step failed.
var lostExportingCache = []string{
	"#30 exporting to image",
	"#30 pushing layers 13.5s done",
	"#30 DONE 13.9s",
	"#31 exporting cache to client directory",
	"#31 preparing build cache for export",
}

func lostBuilder() error {
	return &dockercli.ExitError{Command: "docker run", Code: 1, Stderr: "error: failed to receive status: rpc error: code = Unavailable desc = error reading from server: connection reset by peer"}
}

const buildkitdOOM = "2026-12-23T19:42:43,000000+00:00 Memory cgroup out of memory: Killed process 1824 (buildkitd) total-vm:15892116kB, anon-rss:14420888kB"

func exportDriver(t *testing.T, kernel string) (*Driver, *memDocker, driver.MachineRef) {
	t.Helper()
	d, docker := bakeDriver(t)
	d.clock = clock.NewFake(time.Date(2026, 12, 23, 19, 40, 0, 0, time.UTC))
	d.hooksForTest().kernelLog = func(context.Context) ([]byte, error) { return []byte(kernel), nil }
	ref := machine("claim-1", bakeEnv)
	d.mu.Lock()
	d.machineLocked(ref.MachineID).setup = true
	d.mu.Unlock()
	docker.buildOutput = lostExportingCache
	return d, docker, ref
}

func buildRefWithLogs(t *testing.T, d *Driver, ref driver.MachineRef) (string, error) {
	t.Helper()
	var logs bytes.Buffer
	d.cfg.Log = slog.New(slog.NewJSONHandler(&logs, nil))
	_, _, err := d.build(context.Background(), ref, []sandbox.Build{{Service: "api", Context: project(t), Dockerfile: "Dockerfile"}}, "net", "resolv", bakeSubnet, nil, nil)
	return logs.String(), err
}

// dev, 2026-12-23: the builder died of memory while it wrote a setup's cache,
// after the image was pushed, and the setup was blocked. The cache is an
// extra: the build runs once more without writing it.
func TestABuilderLostWhileWritingTheCacheRunsAgainWithoutTheExport(t *testing.T) {
	d, docker, ref := exportDriver(t, buildkitdOOM)
	n := 0
	docker.duringBuild = func(dockercli.BuildRun) {
		n++
		docker.buildErr = nil
		if n == 1 {
			docker.buildErr = fmt.Errorf("synthetic-canary: %w", lostBuilder())
		}
	}
	logs, err := buildRefWithLogs(t, d, ref)
	if err != nil {
		t.Fatalf("a build that only failed to write its cache failed: %v", err)
	}
	if len(docker.builds) != 2 {
		t.Fatalf("built %d times, want 2", len(docker.builds))
	}
	if docker.builds[0].CacheTo == "" || docker.builds[1].CacheTo != "" || docker.builds[1].RemoteCacheTo != "" {
		t.Fatalf("cache written to %q then %q, want one then none", docker.builds[0].CacheTo, docker.builds[1].CacheTo)
	}
	if !strings.Contains(logs, `"reason":"cache_export"`) {
		t.Fatalf("no build.retry reason=cache_export in the log: %s", logs)
	}
	if strings.Contains(logs, "synthetic-canary") {
		t.Fatal("the builder's own text reached the log")
	}
}

// A builder lost outside the cache's export is not run again, and one the
// kernel killed for memory says so instead of "failed outside the steps".
func TestABuilderTheKernelKilledForMemoryFailsOutOfMemory(t *testing.T) {
	step := []string{"#7 [build 2/3] RUN pnpm run build"}
	for name, tc := range map[string]struct {
		kernel string
		oom    bool
	}{
		"killed in this build": {buildkitdOOM, true},
		"killed before it":     {strings.Replace(buildkitdOOM, "T19:42", "T19:12", 1), false},
		"another process":      {strings.Replace(buildkitdOOM, "(buildkitd)", "(node)", 1), false},
		"no kill":              {"", false},
	} {
		t.Run(name, func(t *testing.T) {
			d, docker, ref := exportDriver(t, tc.kernel)
			docker.buildOutput, docker.buildErr = step, lostBuilder()
			_, err := buildRefWithLogs(t, d, ref)
			if err == nil || errors.Is(err, driver.ErrOutOfMemory) != tc.oom {
				t.Fatalf("err %v, want out of memory %t", err, tc.oom)
			}
			if len(docker.builds) != 1 {
				t.Fatalf("built %d times, want 1", len(docker.builds))
			}
		})
	}
}
