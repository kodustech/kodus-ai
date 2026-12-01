package agent

import (
	"context"
	"errors"
	"sync"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver/fake"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

// ceilingBudget is a docker-gvisor cell under claim limits: a claim is
// counted at its whole 12 GB ceiling, booting or ready, until its driver
// lowers the ceiling (ReadyMemory).
type ceilingBudget struct{}

func (ceilingBudget) ClaimMemory(driver.ClaimSize) driver.ClaimMemory {
	return driver.ClaimMemory{BootMB: 12_288, ReadyMB: 12_288}
}

type settler struct {
	mu    sync.Mutex
	mb    int
	err   error
	asked []string
	// floors is the asked-size floor each call named.
	floors []int
}

func (s *settler) SettleReady(_ context.Context, ref driver.MachineRef, floorMB int) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.asked = append(s.asked, ref.MachineID)
	s.floors = append(s.floors, floorMB)
	return s.mb, s.err
}

func withCeiling(s *settler) func(*Config) {
	return func(c *Config) {
		c.Parts.Memory, c.Parts.ReadyMemory = ceilingBudget{}, s
		c.MemoryAllocatableMB = 15_000
	}
}

// The two sides of a Run on a cell with room for one build and a little
// more: the first is counted at its build ceiling while it builds; once
// ready its driver lowers what it may use, and the second side's build fits
// next to it (15 000 - 2 560 >= 12 288; unsettled, 2 712 MB were free).
func TestTheSecondSideBuildsOnceTheFirstSettlesReady(t *testing.T) {
	s := &settler{mb: 2_560}
	h := newHarness(t, withCeiling(s))
	h.a.accepts = protocol.Accepted(&protocol.AckBody{Accepts: []string{protocol.FeatureCellMemory}})
	h.ready("claim-base")
	if got := h.a.mem.Count("claim-base"); got != 2_560 {
		t.Fatalf("a settled ready claim is counted at %d MB", got)
	}
	if len(s.asked) != 1 || s.asked[0] == "" {
		t.Fatalf("settle asked for %v", s.asked)
	}
	h.ready("claim-pr", func(b *protocol.ClaimAcquireBody) { b.Side = protocol.SidePr })
	if got := h.a.mem.Committed(); got != 2_560+2_560 {
		t.Fatalf("committed = %d", got)
	}
}

// A ceiling the driver could not lower is not counted lower: the claim
// keeps its whole ceiling, and the next build waits.
func TestAReadyClaimTheDriverCouldNotSettleKeepsItsCeiling(t *testing.T) {
	s := &settler{err: errors.New("memory.max refused")}
	h := newHarness(t, withCeiling(s))
	h.a.accepts = protocol.Accepted(&protocol.AckBody{Accepts: []string{protocol.FeatureCellMemory}})
	h.ready("claim-base")
	if got := h.a.mem.Count("claim-base"); got != 12_288 {
		t.Fatalf("an unsettled ready claim is counted at %d MB", got)
	}
	b := h.acquireBody()
	b.Side = protocol.SidePr
	if code := nackCode(h.handle("claim-pr", protocol.MessageTypeClaimAcquire, b)); code != "no_capacity" {
		t.Fatalf("the second build = %q, want no_capacity", code)
	}
}

// 0 is a driver with nothing to lower (no resizable budget): ReadyMB.
func TestASettlerWithNothingToLowerLeavesTheReadySize(t *testing.T) {
	h := newHarness(t, withCeiling(&settler{}))
	h.ready("claim-base")
	if got := h.a.mem.Count("claim-base"); got != 12_288 {
		t.Fatalf("counted at %d MB", got)
	}
}

// A suite shard runs its test runner and browser after ready: its ceiling
// is never lowered to what it held at ready, and it stays counted whole.
func TestASuiteShardKeepsItsCeilingOnceReady(t *testing.T) {
	s := &settler{mb: 2_560}
	h := newHarness(t, withCeiling(s))
	h.a.accepts = protocol.Accepted(&protocol.AckBody{Accepts: []string{protocol.FeatureCellMemory}})
	h.ready("claim-shard", func(b *protocol.ClaimAcquireBody) {
		b.Side = protocol.SidePr
		b.Consumer = protocol.ConsumerSuite
	})
	if len(s.asked) != 0 {
		t.Fatalf("the driver was asked to lower a suite shard: %v", s.asked)
	}
	if got := h.a.mem.Count("claim-shard"); got != 12_288 {
		t.Fatalf("a ready suite shard is counted at %d MB, want its whole ceiling", got)
	}
}

// sizedBudget is a cell whose default claim is 4096 MB: a claim is counted at
// the size it asked, else the default.
type sizedBudget struct{}

func (sizedBudget) ClaimMemory(s driver.ClaimSize) driver.ClaimMemory {
	mb := 4_096
	if s.MemoryMB > 0 {
		mb = s.MemoryMB
	}
	return driver.ClaimMemory{BootMB: mb, ReadyMB: mb}
}

func withSized(s *settler) func(*Config) {
	return func(c *Config) {
		c.Parts.Memory, c.Parts.ReadyMemory = sizedBudget{}, s
		c.Driver.(*fake.Driver).MaxClaimSize = driver.ClaimSize{MemoryMB: 8_192, CPUs: 4}
		c.MemoryAllocatableMB = 15_000
	}
}

func asking(mb int64) func(*protocol.ClaimAcquireBody) {
	return func(b *protocol.ClaimAcquireBody) { b.Size = &protocol.MachineSize{MemoryMb: mb} }
}

// A Run that asked 7168 MB on a cell whose default is 4096 names its asked
// size as the floor of its settle: an app still starting at ready holds
// little, and its ceiling is not lowered under what it asked.
func TestARunThatAskedMoreThanTheDefaultNamesItsSizeAsTheSettleFloor(t *testing.T) {
	s := &settler{mb: 7_168}
	h := newHarness(t, withSized(s))
	h.a.accepts = protocol.Accepted(&protocol.AckBody{Accepts: []string{protocol.FeatureCellMemory}})
	h.ready("claim-big", asking(7_168))
	if len(s.floors) != 1 || s.floors[0] != 7_168 {
		t.Fatalf("settle floors = %v, want [7168]", s.floors)
	}
	if got := h.a.mem.Count("claim-big"); got != 7_168 {
		t.Fatalf("counted at %d MB, want the 7168 it runs under", got)
	}
}

// Default-size Runs, and Runs that asked no more than the default, settle as
// before: no floor.
func TestADefaultSizeRunKeepsSettlingToWhatItHolds(t *testing.T) {
	for name, edit := range map[string]func(*protocol.ClaimAcquireBody){
		"no size":           func(*protocol.ClaimAcquireBody) {},
		"the default size":  asking(4_096),
		"below the default": asking(2_048),
	} {
		t.Run(name, func(t *testing.T) {
			s := &settler{mb: 2_048}
			h := newHarness(t, withSized(s))
			h.a.accepts = protocol.Accepted(&protocol.AckBody{Accepts: []string{protocol.FeatureCellMemory}})
			h.ready("claim-default", edit)
			if len(s.floors) != 1 || s.floors[0] != 0 {
				t.Fatalf("settle floors = %v, want [0]", s.floors)
			}
			if got := h.a.mem.Count("claim-default"); got != 2_048 {
				t.Fatalf("counted at %d MB", got)
			}
		})
	}
}

// Another consumer that asked a size is not floored by this: only a Run is.
func TestAnotherConsumersAskedSizeIsNotAFloor(t *testing.T) {
	s := &settler{mb: 2_048}
	h := newHarness(t, withSized(s))
	h.a.accepts = protocol.Accepted(&protocol.AckBody{Accepts: []string{protocol.FeatureCellMemory}})
	h.ready("claim-prev", asking(7_168), func(b *protocol.ClaimAcquireBody) { b.Consumer = protocol.ConsumerPreview })
	if len(s.floors) != 1 || s.floors[0] != 0 {
		t.Fatalf("settle floors = %v, want [0]", s.floors)
	}
}
