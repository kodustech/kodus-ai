package agent

import (
	"context"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/agent/claims"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/agent/outbox"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

// Memory admission (ADR-070): the rule is admission.Ledger. Here is what the
// agent asks of it: what a claim is counted for while it boots and once
// ready, and what the heartbeat tells the hub.

// maxReportedMemoryMB is the most heartbeat memory may name (1 TiB,
// MAX_CELL_MEMORY_MB in libs/runtime/protocol/messages.ts).
const maxReportedMemoryMB = protocol.MaxCellMemoryMB

// claimMemoryNeed is what a new claim is counted for while it boots: the
// base side of a Run is counted at its ready size when it takes a warm pool
// machine or boots a bake this cell made for its environment, since its
// images are built already; every other claim at its build size. Counting a
// bake-booted base at build size made it wait the whole PR build on
// the dev cell (its build took 0.7 s from the bake's cache).
func (a *Agent) claimMemoryNeed(acq protocol.ClaimAcquireBody, pooled bool) int {
	if acq.Consumer == protocol.ConsumerSandbox {
		// A sandbox at its own size (sandboxMemoryMB). One that takes a
		// blank sandbox adds nothing: the blank is counted already, at the
		// same size, and its memory passes to the claim when taken
		// (countSandbox).
		if pooled {
			return 0
		}
		return a.sandboxMemoryMB(a.sandboxSizeOf(acq))
	}
	mem := a.budget.ClaimMemory(claimSize(acq))
	if acq.Side == protocol.SideBase && (pooled || a.bootsLocalBake(acq)) {
		return mem.ReadyMB
	}
	return mem.BootMB
}

// bootsLocalBake: the claim's image is a bake this cell made for the claim's
// environment at the claim's commit. "latest" before any bake here, "setup",
// a bake made on another cell, or the environment's bake of another commit
// (a PR whose base is an older default branch: demo-grafana#7 after main moved)
// all build, at build size. So does a claim of several repositories: the
// bake's commit is its own repository's, and another may have moved.
func (a *Agent) bootsLocalBake(acq protocol.ClaimAcquireBody) bool {
	b, ok := a.origin.Baked(acq.ImageID)
	return ok && b.OrgID == acq.OrgID && b.EnvironmentID == acq.EnvironmentID && b.SHA == acq.Sha && len(acq.Repos) == 0
}

// memoryReport is heartbeat memory, nil when the cell does no memory
// admission.
func (a *Agent) memoryReport() *protocol.HeartbeatBodyMemory {
	if a.mem == nil {
		return nil
	}
	def := a.budget.ClaimMemory(claimSize(protocol.ClaimAcquireBody{}))
	// Bounded as the protocol bounds them (MAX_CELL_MEMORY_MB).
	clip := func(mb int) int64 { return int64(min(max(mb, 0), maxReportedMemoryMB)) }
	return &protocol.HeartbeatBodyMemory{
		AllocatableMb: clip(a.mem.Allocatable()),
		CommittedMb:   clip(a.mem.Committed()),
		BootMb:        clip(def.BootMB),
		ReadyMb:       clip(def.ReadyMB),
	}
}

// nudgeHeartbeat sends a heartbeat now instead of at the next tick, so the
// hub learns at once what a claim took or gave back.
func (a *Agent) nudgeHeartbeat() {
	select {
	case a.beat <- struct{}{}:
	default:
	}
}

// sandboxSizeOf is the size a sandbox claim runs at: the one it asked, else
// the cell's sandbox size (Config.SandboxSize), never the cell's default
// Run size. Zero only on a cell with no sandbox size: the driver's default.
func (a *Agent) sandboxSizeOf(acq protocol.ClaimAcquireBody) driver.ClaimSize {
	if size := claimSize(acq); !size.IsZero() {
		return size
	}
	return a.cfg.SandboxSize
}

// sandboxMemoryMB is what a sandbox of size is counted for, from its boot to
// its release: all of its machine's memory limit, which its commands and its
// in-memory /workspace share (it builds nothing, so it has no smaller ready
// size). The zero size is the driver's default memory. A driver that counts
// a sandbox for more than its memory (a microVM's VMM, Parts.SandboxMemory)
// names its own figure.
func (a *Agent) sandboxMemoryMB(size driver.ClaimSize) int {
	return a.cfg.Parts.SandboxMemoryMB(size)
}

// countSandbox counts a sandbox claim at its machine's size once it holds
// one: the blank it took (no longer counted under the pool, made at the same
// size), or its own. Admitted at nothing for a blank another claim took
// first, the cell may then be over what it may commit until a claim ends; it
// is logged.
func (a *Agent) countSandbox(c *claims.Claim) {
	if a.mem == nil {
		return
	}
	mb := a.sandboxMemoryMB(a.sandboxSizeOf(c.Acquire))
	if a.mem.Count(c.ID) >= mb {
		return
	}
	if a.mem.Set(c.ID, mb) {
		c.Log.Warn("claim.memory_over", "sandboxMb", mb, "committedMb", a.mem.Committed(), "allocatableMb", a.mem.Allocatable())
	}
	a.nudgeHeartbeat()
}

// countReady counts a claim whose builds are over at its ready size, or at
// the smaller ceiling its driver enforces on it from now on (ReadyMemory,
// docker-gvisor under claim limits, which counts a ready claim at its whole
// ceiling otherwise). The driver lowers the ceiling before it answers: the
// count never drops below what the claim may use. A sandbox builds nothing:
// it stays at its size (countSandbox). A suite shard is never lowered: its
// heaviest work, the test runner and its browser beside the app, starts
// after ready, so what it holds at ready says nothing of what it needs (dev
// 2026-11-30: shards settled at 4 GiB lost the app's emulators to memory
// some ten minutes into the run, on every host). A Run that asked a size
// above the cell's default is lowered no further than that size
// (askedFloorMB): an app still starting at ready holds little of what it
// will need (a heavy monorepo with no healthcheck to wait on).
func (a *Agent) countReady(ctx context.Context, c *claims.Claim) {
	if a.mem == nil || isSandbox(c) {
		return
	}
	ready := a.budget.ClaimMemory(claimSize(c.Acquire)).ReadyMB
	if s := a.cfg.Parts.ReadyMemory; s != nil && c.Acquire.Consumer != protocol.ConsumerSuite {
		mb, err := s.SettleReady(ctx, c.Machines().Workload, a.askedFloorMB(c))
		switch {
		case err != nil:
			c.Log.Warn("claim.memory.settle_failed", "readyMb", ready, "err", err)
		case mb > 0 && mb < ready:
			c.Log.Info("claim.memory.settled", "readyMb", mb, "ceilingMb", ready)
			ready = mb
		}
	}
	if a.mem.Count(c.ID) != ready {
		a.mem.Set(c.ID, ready)
		a.nudgeHeartbeat()
	}
}

// countBoot counts a claim at its build size from now on: a base claim
// admitted at its ready size for the pool machine it was to take, which
// another claim took first, builds after all. The cell may then be over
// what it may commit until a claim ends; it is logged.
func (a *Agent) countBoot(c *claims.Claim) {
	if a.mem == nil {
		return
	}
	boot := a.budget.ClaimMemory(claimSize(c.Acquire)).BootMB
	if a.mem.Count(c.ID) >= boot {
		return
	}
	if a.mem.Set(c.ID, boot) {
		c.Log.Warn("claim.memory_over", "bootMb", boot, "committedMb", a.mem.Committed(), "allocatableMb", a.mem.Allocatable())
	}
	a.nudgeHeartbeat()
}

// askedFloorMB is the size a Run claim asked above the cell's default claim
// size, which its ceiling never settles under; 0 for a claim that asked none
// or no more than the default (those keep settling to what they hold).
func (a *Agent) askedFloorMB(c *claims.Claim) int {
	if c.Acquire.Consumer != protocol.ConsumerRuntime {
		return 0
	}
	asked := claimSize(c.Acquire).MemoryMB
	if asked <= a.budget.ClaimMemory(driver.ClaimSize{}).BootMB {
		return 0
	}
	return asked
}

// memoryReadTimeout bounds the teardown's read of a claim's budget: it runs
// before the machines go, and a slow read must not hold the release.
const memoryReadTimeout = 5 * time.Second

// mbOf is bytes in MB, rounded up and bounded as heartbeat memory is.
func mbOf(b int64) int64 {
	return int64(min(max(int((b+1<<20-1)>>20), 0), maxReportedMemoryMB))
}

// reportMemory says what the claim's memory came to (claim.memory, feature
// claimMemoryPeak): read from its budget while the cell tears it down, before
// the machines go. The kernel's peak of the whole budget (build included), the
// largest working set read while the claim was ready, its OOM kills. One log
// line always; the frame only to a hub whose hello ack accepts the feature.
// Nothing when the cell has no budget to read, the machine is gone, or the
// kernel does not keep a peak. Numbers only: nothing of the app leaves.
func (a *Agent) reportMemory(ctx context.Context, c *claims.Claim) {
	ref := c.Machines().Workload
	if a.cfg.Parts.Health == nil || ref.MachineID == "" {
		return
	}
	rctx, cancel := context.WithTimeout(ctx, memoryReadTimeout)
	h, err := a.cfg.Parts.Health.MachineHealth(rctx, ref)
	cancel()
	if err != nil {
		c.Log.Warn("claim.memory.unread", "err", err)
		return
	}
	if !h.Running || h.PeakBytes <= 0 {
		return
	}
	body := &protocol.ClaimMemoryBody{PeakMb: mbOf(h.PeakBytes), OomKills: int64(min(h.OOMKills, 1_000_000))} //nolint:gosec // G115: bounded above
	attrs := []any{"peakMb", body.PeakMb, "oomKills", body.OomKills, "countedMb", a.countedMB(c.ID)}
	if ws := c.ReadyWorkingSetPeak(); ws > 0 {
		r := mbOf(ws)
		body.ReadyPeakMb = &r
		attrs = append(attrs, "readyPeakMb", r)
	}
	c.Log.Info("claim.memory", attrs...)
	if !a.hubAccepts(protocol.FeatureClaimMemoryPeak) {
		return
	}
	a.goTracked(func(ctx context.Context) {
		_ = a.outbox.Deliver(ctx, outbox.Frame{ClaimID: c.ID, Kind: "claim.memory", Body: body, Log: c.Log})
	})
}

// countedMB is what memory admission counts the claim for now, 0 when the
// cell does no memory admission.
func (a *Agent) countedMB(claimID string) int {
	if a.mem == nil {
		return 0
	}
	return a.mem.Count(claimID)
}
