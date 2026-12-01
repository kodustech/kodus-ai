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
	// workloadReadTimeout bounds one claim's reads.
	workloadReadTimeout = 10 * time.Second
	// workloadMaxReports bounds the frames one claim sends: a service
	// restarting in a loop changes its count at every look.
	workloadMaxReports = 32
	// workloadPhase is the claim.progress phase that carries a change.
	workloadPhase = "workload_state"
)

// workloadSeen is what a claim reported already: its signatures.
type workloadSeen struct{ sigs map[string]struct{} }

// watchWorkloads looks at the ready claims every workloadWatchEvery until ctx ends.
func (a *Agent) watchWorkloads(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-a.clock.After(workloadWatchEvery):
		}
		a.checkWorkloads(ctx)
	}
}

// checkWorkloads reports, for each ready claim, what changed since the last
// look. A claim that is no longer ready is forgotten.
func (a *Agent) checkWorkloads(ctx context.Context) {
	if !a.hubAccepts(protocol.FeatureWorkloadWatch) {
		return
	}
	live := map[string]bool{}
	for _, c := range a.claims.All() {
		if c.State() != claims.Ready || c.Machines().Workload.MachineID == "" {
			continue
		}
		live[c.ID] = true
		a.checkWorkload(ctx, c)
	}
	a.workloadMu.Lock()
	for id := range a.workloadSeen {
		if !live[id] {
			delete(a.workloadSeen, id)
		}
	}
	a.workloadMu.Unlock()
}

func (a *Agent) checkWorkload(ctx context.Context, c *claims.Claim) {
	ref := c.Machines().Workload
	rctx, cancel := context.WithTimeout(ctx, workloadReadTimeout)
	defer cancel()
	states, err := a.cfg.Parts.ServiceStates.ServiceStates(rctx, ref)
	if err != nil {
		c.Log.Warn("workload.states_unreadable", "err", err)
		return
	}
	var changes []workloadChange
	for _, s := range states {
		if ch, ok := serviceChange(s); ok {
			changes = append(changes, ch)
		}
	}
	// The cgroup count says a kill the container's own flag lost (a child
	// the kernel killed while the container kept running).
	if h, herr := a.cfg.Parts.Health.MachineHealth(rctx, ref); herr == nil && h.OOMKills > 0 {
		changes = append(changes, workloadChange{sig: fmt.Sprintf("cgroup:oom_kill:%d", h.OOMKills), msg: fmt.Sprintf("the kernel OOM-killed %d process(es) in the claim's memory budget", h.OOMKills)})
	} else if herr != nil {
		c.Log.Warn("workload.health_unreadable", "err", herr)
	}
	for _, ch := range changes {
		if !a.markWorkloadSeen(c.ID, ch.sig) {
			continue
		}
		c.Log.Warn("workload.changed", "signature", ch.sig, "message", ch.msg)
		a.progress(c, workloadPhase, protocol.ClaimProgressBodyStateDone, nil, []string{ch.sig, ch.msg})
	}
}

// markWorkloadSeen records sig as reported for the claim; false when it was
// before, or the claim has sent all it may (nothing is sent without a hub
// connection, and then the change is looked at again).
func (a *Agent) markWorkloadSeen(claimID, sig string) bool {
	if a.currentConn() == nil {
		return false
	}
	a.workloadMu.Lock()
	defer a.workloadMu.Unlock()
	if a.workloadSeen == nil {
		a.workloadSeen = map[string]*workloadSeen{}
	}
	w := a.workloadSeen[claimID]
	if w == nil {
		w = &workloadSeen{sigs: map[string]struct{}{}}
		a.workloadSeen[claimID] = w
	}
	if _, ok := w.sigs[sig]; ok || len(w.sigs) >= workloadMaxReports {
		return false
	}
	w.sigs[sig] = struct{}{}
	return true
}

type workloadChange struct{ sig, msg string }

// serviceChange is what is wrong with a service container, if anything: it
// was killed for memory, it stopped with a failure, it is restarting or it
// has restarted. A service that finished with exit 0 (a one-shot job) is not
// a change. The signature carries the counts, so a new restart or exit code
// is a new report.
func serviceChange(s driver.ServiceState) (workloadChange, bool) {
	name := safeServiceName(s.Name)
	var what string
	switch {
	case s.OOMKilled:
		what = "oom_killed"
	case (s.Status == "exited" || s.Status == "dead") && s.ExitCode != 0:
		what = "exited"
	case s.Status == "restarting":
		what = "restarting"
	case s.RestartCount > 0:
		what = "restarted"
	default:
		return workloadChange{}, false
	}
	sig := fmt.Sprintf("%s:%s:%d:%d", name, what, s.ExitCode, s.RestartCount)
	msg := fmt.Sprintf("service %s %s (status %s, exit code %d, %d restarts)", name, strings.ReplaceAll(what, "_", " "), s.Status, s.ExitCode, s.RestartCount)
	return workloadChange{sig: sig, msg: msg}, true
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
