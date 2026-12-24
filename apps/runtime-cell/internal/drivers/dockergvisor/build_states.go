package dockergvisor

import (
	"context"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/drivers/dockergvisor/buildstate"
)

// stateStore is what a build needs of the environments' BuildKit states.
type stateStore interface {
	// Acquire picks the state the build mounts as BuildKit's root; false:
	// the build runs on a throwaway state of its own. It does no work
	// proportional to a state's size: it runs on the build's path. A seed
	// may wait, bounded and until ctx ends, for the state's readers to go.
	Acquire(ctx context.Context, req buildstate.Request) (buildstate.State, bool)
	// Warm reads in the background what BuildKit loads as it starts on the
	// environment's state: called as a claim starts, before its build.
	Warm(org, env string)
	// Release gives back what Acquire handed out.
	Release(st buildstate.State)
	// MachineMade says a machine exists, until MachineGone: its builds' cleanup
	// may wait for its end.
	MachineMade(machine string)
	// MachineBuildsSeveral says a machine's project builds more than one image:
	// the spare the next one takes is made at each release.
	MachineBuildsSeveral(machine string)
	// DropParked deletes the released views kept for later, for a disk that
	// is short of room.
	DropParked() error
	// MachineGone says a machine is destroyed: the views its builds released
	// are deleted, and the states' next spares made, by the next Evict.
	MachineGone(machine string)
	// Evict removes the least recently used states nobody holds while the
	// disk is below its floor. It may remove gigabytes, so the cell's
	// periodic sweep runs it, never a build.
	Evict() error
	// EvictOlderThan removes the states nobody holds that were not used for
	// olderThan or longer (zero: every state nobody holds), the least recently
	// used first, and returns the bytes it removed: the watchdog's build cache
	// rung, which keeps what a live build holds.
	EvictOlderThan(olderThan time.Duration) (int64, error)
	// Evicted lists the environments whose state eviction removed and no
	// seed made again, newest first; EvictedAt says it of one.
	Evicted() []buildstate.Evicted
	EvictedAt(org, env string) (time.Time, bool)
	// Settle returns once the store's own background work has ended (a
	// spare's clone, a dropped spare's removal): Shutdown waits for it.
	Settle()
	// SealSpares marks the spares that are views of their state as it is now,
	// before the disk is saved as a template: a host made from it takes one
	// instead of cloning the state on its first build's path.
	SealSpares() (int, error)
}

// noStates is the store of a cell that keeps no state (PersistBuildState
// off): every build runs on its own throwaway state.
type noStates struct{}

func (noStates) Acquire(context.Context, buildstate.Request) (buildstate.State, bool) {
	return buildstate.State{}, false
}
func (noStates) Release(buildstate.State)                    {}
func (noStates) MachineMade(string)                          {}
func (noStates) MachineGone(string)                          {}
func (noStates) MachineBuildsSeveral(string)                 {}
func (noStates) DropParked() error                           { return nil }
func (noStates) Warm(string, string)                         {}
func (noStates) Settle()                                     {}
func (noStates) SealSpares() (int, error)                    { return 0, nil }
func (noStates) Evict() error                                { return nil }
func (noStates) EvictOlderThan(time.Duration) (int64, error) { return 0, nil }
func (noStates) Evicted() []buildstate.Evicted               { return nil }
func (noStates) EvictedAt(string, string) (time.Time, bool) {
	return time.Time{}, false
}

// EvictedBuildStates is driver.BuildStateReporter: the environments whose
// build state this cell's disk floor removed and no seed made again.
func (d *Driver) EvictedBuildStates() []driver.EvictedBuildState {
	ev := d.states.Evicted()
	out := make([]driver.EvictedBuildState, 0, len(ev))
	for _, e := range ev {
		out = append(out, driver.EvictedBuildState{Org: e.Org, Env: e.Env, At: e.At, Rebuild: e.Rebuild, FreeBytes: e.FreeBytes, FloorBytes: e.FloorBytes})
	}
	return out
}
