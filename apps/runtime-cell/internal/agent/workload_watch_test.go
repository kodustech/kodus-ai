package agent

import (
	"context"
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

// A service the kernel killed after ready is reported once, with its name, code and counts and no log.
func TestAServiceKilledAfterReadyIsReportedExactlyOnce(t *testing.T) {
	h, r := watchHarness(t, true)
	if n := look(h); n != 0 {
		t.Fatalf("a healthy claim sent %d frames", n)
	}
	r.set([]driver.ServiceState{{Name: "web", Status: "exited", ExitCode: 137, OOMKilled: true, RestartCount: 2}}, 1)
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
	if !strings.Contains(got, "web:oom_killed:137:2") || !strings.Contains(got, "cgroup:oom_kill:1") {
		t.Fatalf("lines %q", got)
	}
	if n := look(h); n != 2 {
		t.Fatalf("an unchanged state sent again: %d frames", n)
	}
}

// A later change (one more restart, one more kernel kill) is a new report.
func TestEachChangeIsOneMoreReport(t *testing.T) {
	h, r := watchHarness(t, true)
	r.set([]driver.ServiceState{{Name: "web", Status: "running", RestartCount: 1}}, 0)
	if n := look(h); n != 1 {
		t.Fatalf("frames %d", n)
	}
	r.set([]driver.ServiceState{{Name: "web", Status: "running", RestartCount: 2}}, 0)
	if n := look(h); n != 2 {
		t.Fatalf("frames %d", n)
	}
}

// A hub that does not accept the feature gets nothing and nothing is read.
func TestAnOlderHubGetsNoWorkloadFrames(t *testing.T) {
	h, r := watchHarness(t, false)
	r.set([]driver.ServiceState{{Name: "web", Status: "exited", ExitCode: 1}}, 0)
	if n := look(h); n != 0 || r.reads != 0 {
		t.Fatalf("frames %d reads %d", n, r.reads)
	}
}

// A released claim is not looked at any more, and its record is dropped.
func TestAReleasedClaimIsNoLongerWatched(t *testing.T) {
	h, r := watchHarness(t, true)
	r.set([]driver.ServiceState{{Name: "web", Status: "exited", ExitCode: 1}}, 0)
	look(h)
	c, _ := h.a.claims.Get("claim-1")
	c.Release()
	before := r.reads
	r.set([]driver.ServiceState{{Name: "web", Status: "exited", ExitCode: 2}}, 0)
	if n := look(h); n != 1 || r.reads != before {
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
