package agent

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

// stateReader is a docker and cgroup reader the test moves.
type stateReader struct {
	mu     sync.Mutex
	states []driver.ServiceState
	oom    uint64
	reads  int
	// healthErr makes the cgroup read fail.
	healthErr error
}

func (r *stateReader) set(states []driver.ServiceState, oom uint64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.states, r.oom = states, oom
}

func (r *stateReader) ServiceStates(context.Context, driver.MachineRef) ([]driver.ServiceState, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.reads++
	return append([]driver.ServiceState(nil), r.states...), nil
}

func (r *stateReader) MachineHealth(context.Context, driver.MachineRef) (driver.MachineHealth, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.healthErr != nil {
		return driver.MachineHealth{}, r.healthErr
	}
	return driver.MachineHealth{Running: true, OOMKills: r.oom}, nil
}

func isWorkloadFrame(f any) bool {
	p, ok := f.(*protocol.ClaimProgressBody)
	return ok && p.Phase == workloadPhase
}

func watchHarness(t *testing.T, accepts bool) (*harness, *stateReader) {
	t.Helper()
	r := &stateReader{states: []driver.ServiceState{{Name: "web", Status: "running"}, {Name: "seed", Status: "exited"}}}
	h := newHarness(t, func(c *Config) { c.Parts.ServiceStates, c.Parts.Health = r, r })
	if accepts {
		h.a.accepts = map[string]bool{protocol.FeatureWorkloadWatch: true}
	}
	h.ready("claim-1")
	return h, r
}

// look runs one look and waits for the frames it sent.
func look(h *harness) int {
	h.a.checkWorkloads(context.Background())
	h.a.wg.Wait()
	return h.conn.attempts(isWorkloadFrame)
}

// looks is look n times in a row.
func looks(h *harness, n int) int {
	got := 0
	for range n {
		got = look(h)
	}
	return got
}

// A service the kernel killed after ready is reported once, with its name, code and counts and no log.
func TestAServiceKilledAfterReadyIsReportedExactlyOnce(t *testing.T) {
	h, r := watchHarness(t, true)
	if n := looks(h, 2); n != 0 {
		t.Fatalf("a healthy claim sent %d frames", n)
	}
	r.set([]driver.ServiceState{{Name: "web", Status: "exited", ExitCode: 137, OOMKilled: true, RestartCount: 2}}, 1)
	if n := look(h); n != 0 {
		t.Fatalf("a change seen once was sent: %d", n)
	}
	if n := look(h); n != 2 {
		t.Fatalf("want one frame for the service and one for the cgroup, got %d", n)
	}
	var lines []string
	for _, f := range h.conn.frames {
		if isWorkloadFrame(f) {
			lines = append(lines, f.(*protocol.ClaimProgressBody).Lines...)
		}
	}
	got := strings.Join(lines, "|")
	if !strings.Contains(got, "web:oom_killed:137:2") || !strings.Contains(got, "cgroup:oom_kill:1") || strings.Contains(got, "ghp_") {
		t.Fatalf("lines %q", got)
	}
	if n := looks(h, 3); n != 2 {
		t.Fatalf("an unchanged state sent again: %d frames", n)
	}
}

// A change seen on one look and gone on the next (a service between stop and start) is not reported.
func TestAChangeSeenOnceAndGoneIsNotReported(t *testing.T) {
	h, r := watchHarness(t, true)
	look(h)
	r.set([]driver.ServiceState{{Name: "web", Status: "exited", ExitCode: 143}}, 0)
	look(h)
	r.set([]driver.ServiceState{{Name: "web", Status: "running"}}, 0)
	if n := looks(h, 3); n != 0 {
		t.Fatalf("frames %d", n)
	}
}

// A reset or snapshot in flight stops and recreates the services: nothing is read or reported, and the look after it starts from a new baseline.
func TestAReadDuringAResetReportsNothing(t *testing.T) {
	h, r := watchHarness(t, true)
	look(h)
	c, _ := h.a.claims.Get("claim-1")
	end := c.BeginMaintenance()
	r.set([]driver.ServiceState{{Name: "web", Status: "exited", ExitCode: 137}}, 0)
	reads := r.reads
	if n := looks(h, 3); n != 0 || r.reads != reads {
		t.Fatalf("frames %d, reads %d -> %d", n, reads, r.reads)
	}
	end()
	r.set([]driver.ServiceState{{Name: "web", Status: "running"}}, 0)
	if n := looks(h, 3); n != 0 {
		t.Fatalf("frames after the reset %d", n)
	}
}

// What is above zero at the first look is the baseline; only an increase is reported, after two looks.
func TestOnlyAnIncreaseAfterReadyIsReported(t *testing.T) {
	h, r := watchHarness(t, true)
	r.set([]driver.ServiceState{{Name: "web", Status: "running", RestartCount: 3}}, 4)
	if n := looks(h, 3); n != 0 {
		t.Fatalf("the baseline was reported: %d", n)
	}
	r.set([]driver.ServiceState{{Name: "web", Status: "running", RestartCount: 4}}, 5)
	if n := looks(h, 2); n != 2 {
		t.Fatalf("frames %d", n)
	}
	r.set([]driver.ServiceState{{Name: "web", Status: "running", RestartCount: 5}}, 5)
	if n := looks(h, 2); n != 3 {
		t.Fatalf("frames %d", n)
	}
}

// A restart loop fills its own class and sends one capped frame; a later OOM kill still gets through.
func TestARestartLoopDoesNotCrowdOutAnOOMKill(t *testing.T) {
	h, r := watchHarness(t, true)
	look(h)
	for i := 1; i <= workloadCaps[classRestart]+5; i++ {
		r.set([]driver.ServiceState{{Name: "web", Status: "running", RestartCount: i}}, 0)
		looks(h, 2)
	}
	var capped, restarted int
	for _, f := range h.conn.frames {
		if isWorkloadFrame(f) {
			switch l := f.(*protocol.ClaimProgressBody).Lines[0]; {
			case l == "restart:capped":
				capped++
			case strings.Contains(l, ":restarted:"):
				restarted++
			}
		}
	}
	if capped != 1 || restarted != workloadCaps[classRestart] {
		t.Fatalf("capped %d, restarted %d", capped, restarted)
	}
	r.set([]driver.ServiceState{{Name: "web", Status: "exited", ExitCode: 137, OOMKilled: true, RestartCount: 40}}, 2)
	looks(h, 2)
	last := h.conn.frames[len(h.conn.frames)-1].(*protocol.ClaimProgressBody)
	if !strings.HasPrefix(last.Lines[0], "cgroup:oom_kill:2") && !strings.Contains(last.Lines[0], "oom_killed") {
		t.Fatalf("the OOM kill did not get through: %v", last.Lines)
	}
}

// A hub that does not accept the feature gets nothing and nothing is read.
func TestAnOlderHubGetsNoWorkloadFrames(t *testing.T) {
	h, r := watchHarness(t, false)
	r.set([]driver.ServiceState{{Name: "web", Status: "exited", ExitCode: 1}}, 0)
	if n := looks(h, 3); n != 0 || r.reads != 0 {
		t.Fatalf("frames %d reads %d", n, r.reads)
	}
}

// A released claim is not looked at any more, and its record is dropped.
func TestAReleasedClaimIsNoLongerWatched(t *testing.T) {
	h, r := watchHarness(t, true)
	r.set([]driver.ServiceState{{Name: "web", Status: "exited", ExitCode: 1}}, 0)
	looks(h, 2)
	c, _ := h.a.claims.Get("claim-1")
	c.Release()
	before := r.reads
	r.set([]driver.ServiceState{{Name: "web", Status: "exited", ExitCode: 2}}, 0)
	if n := looks(h, 3); n != 1 || r.reads != before {
		t.Fatalf("frames %d, reads %d -> %d", n, before, r.reads)
	}
	if len(h.a.workloadSeen) != 0 {
		t.Fatalf("the claim's record stayed: %v", h.a.workloadSeen)
	}
}

// The loop ends with its context.
func TestTheWatcherStopsWithItsContext(t *testing.T) {
	h, _ := watchHarness(t, true)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	done := make(chan struct{})
	go func() { h.a.watchWorkloads(ctx); close(done) }()
	<-done
}

// A cell without claim limits (no memory reader, as on a dev cell) still watches its services: a service that
// exited after ready is reported, and the hello offers the feature.
func TestAServiceExitIsReportedWithoutAMemoryReader(t *testing.T) {
	r := &stateReader{states: []driver.ServiceState{{Name: "app", Status: "running"}}}
	h := newHarness(t, func(c *Config) { c.Parts.ServiceStates, c.Parts.Health = r, nil })
	offered := false
	for _, f := range h.a.hello(false).Features {
		offered = offered || f == protocol.FeatureWorkloadWatch
	}
	if !offered {
		t.Fatalf("a cell that reads its services' state does not offer %s", protocol.FeatureWorkloadWatch)
	}
	h.a.accepts = map[string]bool{protocol.FeatureWorkloadWatch: true}
	h.ready("claim-1")
	if n := looks(h, 2); n != 0 {
		t.Fatalf("a healthy claim sent %d frames", n)
	}
	r.set([]driver.ServiceState{{Name: "app", Status: "exited", ExitCode: 1}}, 0)
	if n := looks(h, 2); n != 1 {
		t.Fatalf("want one frame for the exited service, got %d", n)
	}
	var lines []string
	for _, f := range h.conn.frames {
		if isWorkloadFrame(f) {
			lines = append(lines, f.(*protocol.ClaimProgressBody).Lines...)
		}
	}
	if got := strings.Join(lines, "|"); !strings.Contains(got, "app:exited:1:0") {
		t.Fatalf("lines %q", got)
	}
}

func workloadLines(h *harness) string {
	var lines []string
	for _, f := range h.conn.frames {
		if isWorkloadFrame(f) {
			lines = append(lines, f.(*protocol.ClaimProgressBody).Lines...)
		}
	}
	return strings.Join(lines, "|")
}

// gVisor: the kernel kills the sentry, the container exits 137 and Docker's OOMKilled flag stays false. The cgroup
// oom_kill count moving is what confirms the memory kill, and the report names the service and its limit.
func TestAnExit137WithoutTheFlagIsAnOOMKillWhenTheCgroupCountMoved(t *testing.T) {
	h, r := watchHarness(t, true)
	look(h)
	r.set([]driver.ServiceState{{Name: "app", Status: "exited", ExitCode: 137, MemoryLimitBytes: 9546 << 20}}, 1)
	looks(h, 2)
	got := workloadLines(h)
	for _, want := range []string{"app:oom_killed:137:0", "memory limit 9546 MB", "confirmed by the claim's cgroup oom_kill count", "cgroup:oom_kill:1"} {
		if !strings.Contains(got, want) {
			t.Fatalf("missing %q in %q", want, got)
		}
	}
}

// An exit 137 with no kernel kill counted is reported as an exit, and says the memory kill is not confirmed.
func TestAnExit137WithoutAnyKernelKillIsNotCalledAnOOMKill(t *testing.T) {
	h, r := watchHarness(t, true)
	look(h)
	r.set([]driver.ServiceState{{Name: "app", Status: "exited", ExitCode: 137}}, 0)
	looks(h, 2)
	got := workloadLines(h)
	if !strings.Contains(got, "app:exited:137:0") || strings.Contains(got, "oom_killed") || !strings.Contains(got, "memory kill not confirmed") {
		t.Fatalf("lines %q", got)
	}
}

// A claim budget the cell cannot read must not hide a dead service.
func TestAnUnreadableCgroupDoesNotHideADeadService(t *testing.T) {
	h, r := watchHarness(t, true)
	look(h)
	r.healthErr = errors.New("cgroup gone")
	r.set([]driver.ServiceState{{Name: "app", Status: "exited", ExitCode: 137, OOMKilled: true, MemoryLimitBytes: 1 << 30}}, 0)
	looks(h, 2)
	got := workloadLines(h)
	if !strings.Contains(got, "app:oom_killed:137:0") || !strings.Contains(got, "kill confirmed by the container state") {
		t.Fatalf("lines %q", got)
	}
}

// A cell whose driver reads service states but has no claim budget (a dev cell, a host with no claim limits) announces the feature, so it must also run the loop.
func TestACellWithoutClaimLimitsStillRunsTheWatcher(t *testing.T) {
	r := &stateReader{}
	h := newHarness(t, func(c *Config) { c.Parts.ServiceStates, c.Parts.Health = r, nil })
	if !h.a.workloadWatchEnabled() {
		t.Fatal("the watcher is not started on a cell that announces workloadWatch")
	}
	h.a.accepts = map[string]bool{protocol.FeatureWorkloadWatch: true}
	h.ready("claim-1")
	look(h)
	r.set([]driver.ServiceState{{Name: "app", Status: "exited", ExitCode: 137}}, 0)
	look(h)
	if n := look(h); n != 1 {
		t.Fatalf("an exit without the cgroup count sent %d frames", n)
	}
	if h2 := newHarness(t, func(c *Config) { c.Parts.ServiceStates = nil }); h2.a.workloadWatchEnabled() {
		t.Fatal("a driver that cannot read services watches")
	}
}

// A change seen once asks for the quick confirming look; a confirmed or steady claim does not.
func TestAChangeSeenOnceAsksForTheQuickLook(t *testing.T) {
	h, r := watchHarness(t, true)
	if h.a.checkWorkloads(context.Background()) {
		t.Fatal("a healthy claim asked for a look")
	}
	r.set([]driver.ServiceState{{Name: "web", Status: "exited", ExitCode: 1}}, 0)
	if !h.a.checkWorkloads(context.Background()) {
		t.Fatal("a change seen once did not ask for its confirming look")
	}
	if h.a.checkWorkloads(context.Background()) {
		t.Fatal("a confirmed and sent change keeps asking")
	}
	h.a.wg.Wait()
}

// An app killed at the compose file's own mem_limit is said to be: on a suite
// shard's own host the customer's 11100m held the app while the host had 20 GB
// free, and "memory limit 11100 MB" alone read as the claim's size.
func TestAnOOMAtTheFilesOwnLimitSaysSo(t *testing.T) {
	for _, declared := range []bool{true, false} {
		h, r := watchHarness(t, true)
		look(h)
		r.set([]driver.ServiceState{{Name: "app", Status: "exited", ExitCode: 137, OOMKilled: true, MemoryLimitBytes: 11100 << 20, MemoryDeclared: declared}}, 0)
		looks(h, 2)
		got := workloadLines(h)
		says := strings.Contains(got, "memory limit 11100 MB set by the compose file's own mem_limit")
		if !strings.Contains(got, "app:oom_killed:137:0") || says != declared {
			t.Fatalf("declared=%v: lines %q", declared, got)
		}
	}
}
