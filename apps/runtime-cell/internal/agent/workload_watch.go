package agent

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/agent/claims"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

// A ready claim's app can die long after ready: the kernel kills a service
// at its memory limit, a process exits, a container restarts. Nothing looks
// then (the boot's watcher ended with compose up, and a probe's vmHealth
// compares the OOM count only around one step), so a suite shard whose app
// died ran on to fail with a timeout and no cause. While a claim is ready
// the cell reads each service's container state and the claim's cgroup
// oom_kill count every workloadWatchEvery and sends one claim.progress frame
// per change (feature workloadWatch): service names, codes, counts and
// states only, never log text. The hub keeps it as a blocker row of the claim.
const (
	// workloadWatchEvery is how often the ready claims are looked at.
	workloadWatchEvery = 20 * time.Second
	// workloadRecheckEvery is how soon a change seen once is looked at again to confirm it: a shard whose app died
	// finishes in seconds, and its claim is gone before a second look 20 s later.
	workloadRecheckEvery = 2 * time.Second
	// workloadReadTimeout bounds one claim's reads; workloadPassTimeout a
	// whole pass, so a hung daemon cannot stall it claim after claim.
	workloadReadTimeout = 10 * time.Second
	workloadPassTimeout = 30 * time.Second
	// workloadPhase is the claim.progress phase that carries a change.
	workloadPhase = "workload_state"
	// workloadConfirmLooks is how many consecutive looks must see a change
	// before it is sent: a service caught between stop and start is not one.
	workloadConfirmLooks = 2
)

// Each class of change has its own cap per claim, so a service restarting in
// a loop cannot crowd out the first OOM kill. At its cap a class sends one
// "capped" frame and no more.
const (
	classOOM     = "oom"
	classExit    = "exit"
	classRestart = "restart"
)

var workloadCaps = map[string]int{classOOM: 8, classExit: 8, classRestart: 16}

// workloadSeen is what the watcher keeps of one claim.
type workloadSeen struct {
	epoch    int
	baseline bool
	restarts map[string]int
	oomKills uint64
	oomUnset bool
	pending  map[string]int
	sent     map[string]struct{}
	count    map[string]int
	capped   map[string]bool
}

// unconfirmed is whether a change was seen and not yet sent or capped: its confirming look is due.
func (w *workloadSeen) unconfirmed() bool {
	for sig := range w.pending {
		if _, done := w.sent[sig]; !done {
			return true
		}
	}
	return false
}

func newWorkloadSeen() *workloadSeen {
	return &workloadSeen{pending: map[string]int{}, sent: map[string]struct{}{}, count: map[string]int{}, capped: map[string]bool{}}
}

// workloadWatchEnabled is whether this cell watches workloads at all: the driver reads the services' state. The
// claim's memory events (Health) only add the cgroup's OOM count, so a cell without claim limits (a dev cell, a host
// with no claim limits) watches too. The hello announces the feature on the same condition: announcing it while the loop never runs
// leaves the hub with no rows and no way to tell.
func (a *Agent) workloadWatchEnabled() bool {
	return a.cfg.Parts.ServiceStates != nil
}

// watchWorkloads looks at the ready claims every workloadWatchEvery until ctx ends, and again after
// workloadRecheckEvery while a change waits for its confirming look.
func (a *Agent) watchWorkloads(ctx context.Context) {
	wait := workloadWatchEvery
	for {
		select {
		case <-ctx.Done():
			return
		case <-a.clock.After(wait):
		}
		wait = workloadWatchEvery
		if a.checkWorkloads(ctx) {
			wait = workloadRecheckEvery
		}
	}
}

// checkWorkloads reports, for each ready claim, what changed since the last
// look. A claim that is no longer ready is forgotten. It says whether a change
// is waiting for its confirming look.
func (a *Agent) checkWorkloads(ctx context.Context) bool {
	if !a.hubAccepts(protocol.FeatureWorkloadWatch) {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, workloadPassTimeout)
	defer cancel()
	live := map[string]bool{}
	waiting := false
	for _, c := range a.claims.All() {
		if c.State() != claims.Ready || c.Machines().Workload.MachineID == "" {
			continue
		}
		live[c.ID] = true
		if ctx.Err() != nil {
			continue
		}
		a.checkWorkload(ctx, c)
		a.workloadMu.Lock()
		waiting = waiting || a.workloadOfLocked(c.ID).unconfirmed()
		a.workloadMu.Unlock()
	}
	a.workloadMu.Lock()
	for id := range a.workloadSeen {
		if !live[id] {
			delete(a.workloadSeen, id)
		}
	}
	a.workloadMu.Unlock()
	return waiting
}

func (a *Agent) checkWorkload(ctx context.Context, c *claims.Claim) {
	w := a.workloadOf(c.ID)
	active, epoch := c.Maintenance()
	if active {
		// A reset or snapshot stops and recreates the services on purpose.
		a.workloadMu.Lock()
		w.pending, w.baseline = map[string]int{}, false
		a.workloadMu.Unlock()
		return
	}
	ref := c.Machines().Workload
	rctx, cancel := context.WithTimeout(ctx, workloadReadTimeout)
	defer cancel()
	states, err := a.cfg.Parts.ServiceStates.ServiceStates(rctx, ref)
	if err != nil {
		c.Log.Warn("workload.states_unreadable", "err", err)
		return
	}
	// The claim's cgroup OOM count, where the cell has claim limits: without them (no Health) each service's own
	// OOMKilled still says it.
	// An unreadable budget does not hide the services: they are reported from their own state, and the cgroup count
	// (oomKnown false) is simply not compared this look.
	var oomKills uint64
	oomKnown := false
	if a.cfg.Parts.Health != nil {
		h, herr := a.cfg.Parts.Health.MachineHealth(rctx, ref)
		if herr != nil {
			c.Log.Warn("workload.health_unreadable", "err", herr)
		} else {
			oomKills, oomKnown = h.OOMKills, true
			if h.Running {
				c.NoteReadyWorkingSet(h.WorkingSetBytes) // claim.memory readyPeakMb
			}
		}
	}
	// A maintenance that began during the reads makes them untrustworthy.
	if now, e := c.Maintenance(); now || e != epoch {
		return
	}
	a.workloadMu.Lock()
	if !w.baseline || w.epoch != epoch {
		// The first look after ready (or after a reset) is the baseline: a
		// restart count or kernel kill count already above zero is not news.
		w.baseline, w.epoch, w.oomKills, w.restarts, w.pending = true, epoch, oomKills, map[string]int{}, map[string]int{}
		w.oomUnset = a.cfg.Parts.Health != nil && !oomKnown
		for _, s := range states {
			w.restarts[s.Name] = s.RestartCount
		}
	}
	// The kernel killed something in the claim's budget since ready: a service that exited 137 without Docker's
	// OOMKilled flag (gVisor: the sentry is the process the kernel kills) is then a confirmed memory kill.
	if oomKnown && w.oomUnset {
		// The budget could not be read at the baseline look: this read is the baseline of the count.
		w.oomKills, w.oomUnset = oomKills, false
	}
	cgroupKill := oomKnown && oomKills > w.oomKills
	var changes []workloadChange
	for _, s := range states {
		if ch, ok := serviceChange(s, w.restarts[s.Name], cgroupKill); ok {
			changes = append(changes, ch)
		}
	}
	if cgroupKill {
		changes = append(changes, workloadChange{class: classOOM, sig: fmt.Sprintf("cgroup:oom_kill:%d", oomKills), msg: fmt.Sprintf("the kernel OOM-killed %d process(es) in the claim's memory budget since ready", oomKills-w.oomKills)})
	}
	next := map[string]int{}
	var out []workloadChange
	for _, ch := range changes {
		n := w.pending[ch.sig] + 1
		next[ch.sig] = n
		if n < workloadConfirmLooks {
			continue
		}
		if _, done := w.sent[ch.sig]; done {
			continue
		}
		if w.count[ch.class] >= workloadCaps[ch.class] {
			w.sent[ch.sig] = struct{}{} // never sent, and not waiting for a look either
			if !w.capped[ch.class] {
				w.capped[ch.class] = true
				out = append(out, workloadChange{class: ch.class, sig: ch.class + ":capped", msg: fmt.Sprintf("more %s changes than the cell reports for one claim (%d): the rest are in the cell's log", ch.class, workloadCaps[ch.class])})
			}
			continue
		}
		w.count[ch.class]++
		w.sent[ch.sig] = struct{}{}
		out = append(out, ch)
	}
	w.pending = next
	a.workloadMu.Unlock()
	for _, ch := range out {
		if a.currentConn() == nil {
			// Nothing was delivered: look at it again.
			a.workloadMu.Lock()
			delete(w.sent, ch.sig)
			w.count[ch.class]--
			w.capped[ch.class] = false
			a.workloadMu.Unlock()
			continue
		}
		c.Log.Warn("workload.changed", "signature", ch.sig, "message", ch.msg)
		a.progress(c, workloadPhase, protocol.ClaimProgressBodyStateDone, nil, []string{ch.sig, ch.msg})
	}
}

func (a *Agent) workloadOf(claimID string) *workloadSeen {
	a.workloadMu.Lock()
	defer a.workloadMu.Unlock()
	return a.workloadOfLocked(claimID)
}

func (a *Agent) workloadOfLocked(claimID string) *workloadSeen {
	if a.workloadSeen == nil {
		a.workloadSeen = map[string]*workloadSeen{}
	}
	w := a.workloadSeen[claimID]
	if w == nil {
		w = newWorkloadSeen()
		a.workloadSeen[claimID] = w
	}
	return w
}

type workloadChange struct{ class, sig, msg string }

// serviceChange is what is wrong with a service container, if anything: it
// was killed for memory, it stopped with a failure, it is restarting or it
// has restarted. A service that finished with exit 0 (a one-shot job) is not
// a change. The signature carries the counts, so a new restart or exit code
// is a new report.
func serviceChange(s driver.ServiceState, baseRestarts int, cgroupKill bool) (workloadChange, bool) {
	name := safeServiceName(s.Name)
	var what, class string
	switch {
	case s.OOMKilled, (s.Status == "exited" || s.Status == "dead") && s.ExitCode == 137 && cgroupKill:
		what, class = "oom_killed", classOOM
	case (s.Status == "exited" || s.Status == "dead") && s.ExitCode != 0:
		what, class = "exited", classExit
	case s.Status == "restarting":
		what, class = "restarting", classRestart
	case s.RestartCount > baseRestarts:
		what, class = "restarted", classRestart
	default:
		return workloadChange{}, false
	}
	sig := fmt.Sprintf("%s:%s:%d:%d", name, what, s.ExitCode, s.RestartCount)
	msg := fmt.Sprintf("service %s %s (status %s, exit code %d, %d restarts", name, strings.ReplaceAll(what, "_", " "), s.Status, s.ExitCode, s.RestartCount)
	if s.MemoryLimitBytes > 0 {
		msg += fmt.Sprintf(", memory limit %d MB", s.MemoryLimitBytes>>20)
		if s.MemoryDeclared {
			msg += " set by the compose file's own mem_limit, which a larger machine size does not raise"
		}
	}
	switch {
	case what == "oom_killed" && s.OOMKilled:
		msg += ", kill confirmed by the container state"
	case what == "oom_killed":
		msg += ", kill confirmed by the claim's cgroup oom_kill count"
	case s.ExitCode == 137:
		msg += ", SIGKILL: memory kill not confirmed"
	}
	msg += ")"
	return workloadChange{class: class, sig: sig, msg: msg}, true
}

// safeServiceName keeps the characters a compose service name has, so a
// signature is one token the hub accepts.
func safeServiceName(n string) string {
	var b strings.Builder
	for _, r := range n {
		if b.Len() >= 64 {
			break
		}
		if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_' || r == '.' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	return b.String()
}
