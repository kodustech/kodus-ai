//go:build unix

package agent

import (
	"context"
	"strings"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver/fake"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/observer"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

func isClaimMemory(f any) bool { _, ok := f.(*protocol.ClaimMemoryBody); return ok }

// memoryHarness: a cell whose driver reads the claim's budget (Health), the probe's reads answering health before
// the step and during after it.
func memoryHarness(t *testing.T, accepts bool, before, during driver.MachineHealth) *harness {
	t.Helper()
	hd := &healthDriver{health: before, during: during}
	h := newHarness(t, func(cfg *Config) {
		hd.Driver = cfg.Driver.(*fake.Driver)
		cfg.Driver, cfg.Parts.Health = hd, hd
		cfg.Observers = func(context.Context, ClaimInfo, []observer.Target) (observer.Client, error) { return liar{}, nil }
	})
	if accepts {
		h.a.accepts = map[string]bool{protocol.FeatureClaimMemoryPeak: true}
	}
	return h
}

func (h *harness) probeOnce(claimID string) {
	h.t.Helper()
	probe := &protocol.ProbeRunBody{StepID: step1, Probe: protocol.Probe{
		ID: "p", Origin: protocol.ProbeOriginAgent, Purpose: "p", Expected: "200",
		Compare: []protocol.CompareField{protocol.CompareFieldStatus},
		Spec:    protocol.ProbeSpec{HTTP: &protocol.HTTPProbe{Target: protocol.ProbeTarget{Service: "api", Port: 80}, Method: protocol.HTTPMethodGet, Path: "/", TimeoutMs: 1000}},
	}}
	if err := h.handle(claimID, protocol.MessageTypeProbeRun, probe); err != nil {
		h.t.Fatal(err)
	}
	h.conn.next(h.t, isResult(step1))
}

func (h *harness) releaseClaim(claimID string) {
	h.t.Helper()
	if err := h.handle(claimID, protocol.MessageTypeClaimRelease, &protocol.ClaimReleaseBody{}); err != nil {
		h.t.Fatal(err)
	}
	h.a.Wait()
}

// Ravion idea 2: a claim is sized from what its environment really used, so the cell reads the claim's budget when it
// tears the claim down, before its machines go, and tells the hub: the kernel's peak of the whole claim (build
// included) and the largest working set read while it was ready (each probe's health read). In MB, numbers only.
func TestReleaseReportsWhatTheClaimsMemoryCameTo(t *testing.T) {
	before := driver.MachineHealth{Running: true, PeakBytes: 3 << 30, WorkingSetBytes: 1 << 30, OOMKills: 1}
	during := driver.MachineHealth{Running: true, PeakBytes: 3 << 30, WorkingSetBytes: 1536 << 20, OOMKills: 1}
	h := memoryHarness(t, true, before, during)
	h.ready("claim-1")
	h.probeOnce("claim-1")
	h.releaseClaim("claim-1")
	m := h.conn.next(t, isClaimMemory).(*protocol.ClaimMemoryBody)
	if m.PeakMb != 3072 || m.ReadyPeakMb == nil || *m.ReadyPeakMb != 1536 || m.OomKills != 1 {
		t.Fatalf("claim.memory %+v (readyPeakMb %v), want peak 3072, ready peak 1536, 1 OOM kill", m, m.ReadyPeakMb)
	}
	if logs := h.logs.String(); !strings.Contains(logs, "msg=claim.memory") || !strings.Contains(logs, "peakMb=3072") || !strings.Contains(logs, "readyPeakMb=1536") {
		t.Fatalf("no claim.memory log line with the numbers:\n%s", logs)
	}
}

// A hub whose hello ack does not accept claimMemoryPeak gets no frame (its strict decoder refuses the type); the
// cell's own log line still says it.
func TestAnOlderHubGetsNoClaimMemoryButTheCellLogsIt(t *testing.T) {
	health := driver.MachineHealth{Running: true, PeakBytes: 2 << 30, WorkingSetBytes: 1 << 30}
	h := memoryHarness(t, false, health, health)
	h.ready("claim-1")
	h.releaseClaim("claim-1")
	if n := h.conn.attempts(isClaimMemory); n != 0 {
		t.Fatalf("claim.memory sent %d times to a hub that does not accept it", n)
	}
	if logs := h.logs.String(); !strings.Contains(logs, "msg=claim.memory") || !strings.Contains(logs, "peakMb=2048") {
		t.Fatalf("no claim.memory log line:\n%s", logs)
	}
}

// Nothing to say: a kernel without memory.peak (peak unknown) or a cell with no budget to read sends no frame, and a
// claim no probe read while ready sends no readyPeakMb.
func TestNoPeakNoClaimMemory(t *testing.T) {
	h := memoryHarness(t, true, driver.MachineHealth{Running: true, WorkingSetBytes: 1 << 30}, driver.MachineHealth{Running: true})
	h.ready("claim-1")
	h.releaseClaim("claim-1")
	if n := h.conn.attempts(isClaimMemory); n != 0 {
		t.Fatalf("claim.memory sent %d times with no peak", n)
	}

	plain := newHarness(t)
	plain.a.accepts = map[string]bool{protocol.FeatureClaimMemoryPeak: true}
	plain.ready("claim-1")
	plain.releaseClaim("claim-1")
	if n := plain.conn.attempts(isClaimMemory); n != 0 {
		t.Fatalf("claim.memory sent %d times by a cell with no budget to read", n)
	}

	unread := memoryHarness(t, true, driver.MachineHealth{Running: true, PeakBytes: 1 << 30}, driver.MachineHealth{Running: true, PeakBytes: 1 << 30})
	unread.ready("claim-1")
	unread.releaseClaim("claim-1")
	if m := unread.conn.next(t, isClaimMemory).(*protocol.ClaimMemoryBody); m.ReadyPeakMb != nil || m.PeakMb != 1024 {
		t.Fatalf("claim.memory %+v, want peak 1024 and no ready peak", m)
	}
}

// The hello names claimMemoryPeak only where the driver reads the claim's budget.
func TestHelloNamesClaimMemoryPeakOnlyWithABudgetReader(t *testing.T) {
	named := func(h *harness) bool {
		for _, f := range h.a.hello(false).Features {
			if f == protocol.FeatureClaimMemoryPeak {
				return true
			}
		}
		return false
	}
	if !named(memoryHarness(t, false, driver.MachineHealth{}, driver.MachineHealth{})) {
		t.Fatal("a cell that reads claim budgets does not name claimMemoryPeak")
	}
	if named(newHarness(t)) {
		t.Fatal("a cell with no budget reader names claimMemoryPeak")
	}
}
