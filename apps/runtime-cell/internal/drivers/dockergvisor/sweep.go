package dockergvisor

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/lifecycle"
)

// SweepExpired destroys every machine of this cell whose kodus:hard-expires
// has passed, and removes every other container of the cell past it (a
// builder a crashed or killed cell left running). Nothing of a claim
// outlives its ceiling, whatever happened to the cell: a machine goes with
// its project, volumes, built images and directories, and its claim
// network once no machine of the claim is left on it, as the independent
// reaper takes it (reap.go). A container with no or a bad ceiling is past
// it (driver.Expired).
func (d *Driver) SweepExpired(ctx context.Context, now time.Time) ([]string, error) {
	rp := d.reaper()
	gs, err := rp.expired(ctx, now)
	if err != nil {
		return nil, err
	}
	var gone []string
	var errs []error
	// Golden data of a machine already gone (golden.go), past its ceiling.
	all, err := rp.groups(ctx)
	if err != nil {
		return nil, err
	}
	live := map[string]bool{}
	for _, g := range all {
		live[g.name] = true
	}
	orphans, err := rp.orphanGolden(ctx, live)
	if err != nil {
		return nil, err
	}
	for _, o := range orphans {
		if !driver.Expired(o.Tags, now) {
			continue
		}
		if err := rp.removeGolden(ctx, o.MachineID); err != nil {
			errs = append(errs, err)
			continue
		}
		gone = append(gone, o.MachineID)
	}
	for _, g := range gs {
		var err error
		if g.machine() {
			err = d.destroyExpired(ctx, rp, g)
		} else {
			err = rp.removeLone(ctx, g.containers)
		}
		if err != nil {
			errs = append(errs, err)
			continue
		}
		gone = append(gone, g.name)
	}
	errs = append(errs, d.releaseIdleNetworks(ctx, rp, now), d.sweepToolLayers(ctx, now))
	return gone, errors.Join(errs...)
}

// releaseIdleNetworks releases the claim networks no machine is left on
// (Reaper.idleNetworks) through ReleaseClaim, which also ends a claim's
// resource group under claim limits.
func (d *Driver) releaseIdleNetworks(ctx context.Context, rp *Reaper, now time.Time) error {
	idle, err := rp.idleNetworks(ctx, now, idleNetworkGrace)
	errs := []error{err}
	for _, n := range idle {
		if err := d.ReleaseClaim(ctx, driver.ClaimNetwork{WorkloadGroupID: n, ObserverGroupID: n}); err != nil {
			errs = append(errs, err)
			continue
		}
		d.log().Info("sweep.network.released", "network", n)
	}
	return errors.Join(errs...)
}

// destroyExpired is Destroy for a machine past its ceiling, and what only
// the driver's memory would have removed when it has none of the machine
// (a cell that restarted): the images built for it and its directories.
// Then its claim network, which no release will come for.
func (d *Driver) destroyExpired(ctx context.Context, rp *Reaper, g reapGroup) error {
	if !machineNamePattern.MatchString(g.name) {
		return fmt.Errorf("dockergvisor: sweep: %q is not a machine name", g.name)
	}
	d.mu.Lock()
	_, known := d.machines[g.name]
	d.mu.Unlock()
	if d.cfg.ClaimLimits != nil {
		for _, network := range g.networks() {
			labels, err := d.d.NetworkLabels(ctx, network)
			if err != nil {
				return err
			}
			if labels == nil || labels["kodus.cell"] != d.cfg.CellID || labels["kodus.org"] == "" {
				continue
			}
			d.mu.Lock()
			if d.limitGroups == nil {
				d.limitGroups = map[string]limitGroup{}
			}
			if d.limitGroups[network].key == "" {
				d.limitGroups[network] = limitGroup{key: resourceKey(d.cfg.CellID, labels["kodus.org"], network), network: network}
			}
			d.mu.Unlock()
		}
	}
	err := d.Destroy(ctx, driver.MachineRef{MachineID: g.name, Tags: g.tags()})
	if err != nil {
		return err
	}
	if !known {
		err = errors.Join(rp.removeBuilt(ctx, g), rp.removeDirs(g.name))
	}
	return errors.Join(err, rp.releaseNetworks(ctx, g.networks()))
}

// Sweep is the cell's periodic sweep (cmd/cell): what SweepExpired removes,
// and a start of ReclaimDisk on a goroutine of its own. Removing a state or
// the trash may take minutes; a machine past its ceiling must not wait for
// it, so the sweep never does. A reclaim's error is logged, not returned.
func (d *Driver) Sweep(ctx context.Context, now time.Time) ([]string, error) {
	d.reclaim.start(d.bg, d.ReclaimDisk, d.log())
	gone, err := d.SweepExpired(ctx, now)
	return gone, errors.Join(err, d.sweepLimitGroups(ctx))
}

// diskReclaim runs one reclaim at a time: a sweep that comes while the
// last one still removes bytes skips its turn instead of piling up a second
// walk of the same directories.
type diskReclaim struct {
	busy    atomic.Bool
	running sync.WaitGroup
}

// start runs reclaim on a goroutine of bg, the driver's background work
// that Shutdown waits for; false when one still runs or the driver closes.
func (r *diskReclaim) start(bg *lifecycle.Group, reclaim func() error, log *slog.Logger) bool {
	if !r.busy.CompareAndSwap(false, true) {
		return false
	}
	r.running.Add(1)
	started := bg.Go("disk reclaim", func(context.Context) error {
		defer r.running.Done()
		defer r.busy.Store(false)
		if err := reclaim(); err != nil {
			log.Warn("disk.reclaim.failed", "err", err)
		}
		return nil
	})
	if !started {
		r.running.Done()
		r.busy.Store(false)
	}
	return started
}

// wait returns once the reclaim started last has ended.
func (r *diskReclaim) wait() { r.running.Wait() }

// ReclaimDisk removes what may take gigabytes and no build holds, in the
// order docs/runtime/persistent-state.md D7 sets: the build cache generations
// no build reads any more and, while the disk is below its floor, the exported
// caches (evictCaches), then the BuildKit states cheapest to keep. (Preview
// states, between the two in D7, do not exist yet.) It runs on the sweep, off
// every build's path, and as a rung of the disk watchdog's ladder. Below the
// margin (diskShort) it also drops the template's tarballs of images Docker
// loaded and, on a host bound to one org, the bake image tags: a build
// that fills the disk is stopped by the watchdog, not by the admission check,
// so the images have to go here too (dev 2026-12-11: a lockfile change filled
// the disk mid-build beside 26 GB of the template's bake).
func (d *Driver) ReclaimDisk() error {
	err := errors.Join(d.dropParkedViews(), d.caches.Sweep(), d.evictCaches(), d.states.Evict())
	ctx, cancel := context.WithTimeout(context.Background(), bakeReclaimTimeout)
	defer cancel()
	if short := d.diskShort(ctx); short != nil && !errors.Is(short, driver.ErrDiskCapacity) {
		err = errors.Join(err, short)
	}
	return err
}

// dropParkedViews gives the released build views' bytes back while a disk is
// under the cell's own margin, which may be above the state store's floor: the
// watchdog and the build margin stop claims by it.
func (d *Driver) dropParkedViews() error {
	if d.cfg.DiskMinFreeBytes <= 0 {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), closeTimeout)
	defer cancel()
	if what, _ := d.diskUnder(ctx, d.diskMargin()); what == "" {
		return nil
	}
	return d.states.DropParked()
}

// bakeReclaimTimeout bounds the bake images ReclaimDisk removes from Docker.
const bakeReclaimTimeout = 5 * time.Minute
