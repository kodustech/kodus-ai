package dockergvisor

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/bakecatalog"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/dockercli"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/drivers/dockergvisor/buildstate"
)

// The disk margin (R3-03, F1-01). Every claim of the cell writes to the same
// two filesystems: the work directory (build outputs, BuildKit state views,
// registries, caches) and Docker's data root (writable layers, volumes,
// logs). The agent's watchdog stops every claim once either is under the
// cell's floor (Config.DiskMinFreeBytes). One claim's build writing without
// end (a RUN that fills its BuildKit state view, which no image bound
// measures) used to bring every tenant there. The driver keeps a margin of
// one floor above it: under twice the floor a new workload is refused, as
// microvm refuses one its disk cannot hold, and the running build that
// wrote the most is stopped, one at a time (watchBuildDisk), both with
// driver.ErrDiskCapacity, so the other claims' builds run on. A running
// workload that fills a volume is the watchdog's to stop first
// (ClaimDiskUsage, agent disk_watch.go).

// diskShort says why the cell's disks have no room for more of a claim's
// writes, or nil: either has less than twice the floor free. A disk that
// cannot be read is nil: the watchdog reads it too.
func (d *Driver) diskShort(ctx context.Context) error {
	return d.checkDiskMargin(ctx, true)
}

// Build monitoring must never wait for Docker image removal. Admission
// and the periodic sweep can reclaim space before deciding.
func (d *Driver) checkDiskMargin(ctx context.Context, reclaim bool) error {
	if d.cfg.DiskMinFreeBytes <= 0 {
		return nil
	}
	margin := d.diskMargin()
	short := func() (string, int64) { return d.diskUnder(ctx, margin) }
	what, n := short()
	if what != "" && reclaim {
		if err := d.waitForBakeReclaim(ctx, func() bool { disk, _ := short(); return disk != "" }); err != nil {
			return err
		}
		what, n = short()
	}
	if what != "" {
		return fmt.Errorf("%w: %s has %d MiB free, under the %d MiB margin above the cell's floor", driver.ErrDiskCapacity, what, n>>20, margin>>20)
	}
	return nil
}

// diskUnder names the first of the cell's disks (the work disk, then
// Docker's) with less than limit free, and its free bytes; "" when none is.
// A disk that cannot be read is not under: the watchdog reads it too.
func (d *Driver) diskUnder(ctx context.Context, limit int64) (string, int64) {
	free := buildstate.FreeBytes
	if d.hooks != nil && d.hooks.freeBytes != nil {
		free = d.hooks.freeBytes
	}
	disks := []struct{ what, path string }{{"the cell's work disk", d.workDir()}}
	if root := d.dataRootOf(ctx); root != "" {
		disks = append(disks, struct{ what, path string }{"Docker's disk", root})
	}
	for _, disk := range disks {
		if n, err := free(disk.path); err == nil && n < limit {
			return disk.what, n
		}
	}
	return "", 0
}

// buildDiskReclaimGrace bounds how long a build under the margin runs on
// while the reclaim it started frees space (reclaimFirst).
const buildDiskReclaimGrace = 3 * time.Minute

// diskRescue is one running build's wait for a reclaim, from the first
// tick its watch found the disk under the margin.
type diskRescue struct {
	since   time.Time
	started bool
	gaveUp  bool
}

// reclaimFirst says whether a build its watch found under the margin runs on
// for now instead of being stopped. Before, the build that wrote the most was
// stopped within one tick, before anything was freed: the agent's relief
// ladder, whose fstrim gives back what builds deleted inside the work file,
// runs every 15 s, and the sweep's reclaim once a minute. On a host made from
// a template every incremental setup of a busy main died that way, at 8.5 to
// 10 GB free, while the fstrim the watchdog ran seconds later brought Docker's
// disk back to 25-30 GB. Now the first tick under the margin starts
// relieveBuildDisk (fstrim, then ReclaimDisk and fstrim again while still
// short), and the build runs on while it runs, for at most
// buildDiskReclaimGrace, and while every disk is above halfway between the
// floor and the margin: under that, or once the relief ended with the disk
// still under the margin, it is stopped as before, so the claim that wrote
// takes the disk_capacity and not the agent's floor watchdog, which stops
// every claim of the cell.
func (d *Driver) reclaimFirst(ctx context.Context, r *diskRescue) bool {
	floor := d.cfg.DiskMinFreeBytes
	if what, _ := d.diskUnder(ctx, floor+(d.diskMargin()-floor)/2); what != "" {
		return false
	}
	now := d.clock.Now()
	if r.since.IsZero() {
		r.since = now
		d.log().Info("build.disk.reclaim_first", "grace", buildDiskReclaimGrace)
	}
	if now.Sub(r.since) >= buildDiskReclaimGrace {
		r.giveUp(d, "build.disk.reclaim_too_slow", now)
		return false
	}
	if !r.started {
		// One reclaim at a time: while the sweep's runs, this build waits for
		// it and starts its own once it ended.
		r.started = d.reclaim.start(d.bg, d.relieveBuildDisk, d.log())
		return true
	}
	if d.reclaim.busy.Load() {
		return true
	}
	r.giveUp(d, "build.disk.reclaim_short", now)
	return false
}

// giveUp says once why the build is no longer kept running for a reclaim.
func (r *diskRescue) giveUp(d *Driver, why string, now time.Time) {
	if !r.gaveUp {
		r.gaveUp = true
		d.log().Warn(why, "waited", now.Sub(r.since))
	}
}

// relieveBuildDisk gives disk back to a build under the margin, cheapest
// first: fstrim, then, while a disk is still under the margin, ReclaimDisk
// and fstrim again, so what it deleted inside the work file reaches Docker's
// disk. The agent's relief ladder runs the same rungs on its own tick.
func (d *Driver) relieveBuildDisk() error {
	ctx, cancel := context.WithTimeout(context.Background(), buildDiskReclaimGrace)
	defer cancel()
	d.trimDisk(ctx, "build_margin")
	if what, _ := d.diskUnder(ctx, d.diskMargin()); what == "" {
		return nil
	}
	err := d.reclaimDisk()
	if what, _ := d.diskUnder(ctx, d.diskMargin()); what != "" {
		d.trimDisk(ctx, "after_reclaim")
	}
	return err
}

// trimDisk runs Config.DiskTrim, when set, and logs what it gave back.
func (d *Driver) trimDisk(ctx context.Context, why string) {
	if d.cfg.DiskTrim == nil {
		return
	}
	n, err := d.cfg.DiskTrim(ctx)
	if err != nil {
		d.log().Warn("disk.trim_failed", "why", why, "err", err)
		return
	}
	what, _ := d.diskUnder(ctx, d.diskMargin())
	d.log().Info("disk.trimmed", "why", why, "trimmedBytes", n, "stillUnder", what)
}

// reclaimDisk is ReclaimDisk, through the test hook when set.
func (d *Driver) reclaimDisk() error {
	if d.hooks != nil && d.hooks.reclaimDisk != nil {
		return d.hooks.reclaimDisk()
	}
	return d.ReclaimDisk()
}

// reclaimKeptImages removes the template's tarballs (bake_keep.go) of the
// images this host loaded back into Docker, and returns the bytes it freed.
// Only a load that finished with the image listed counts: a tarball still
// loading, given up on, or of an image Docker never had stays. A host that is
// later sealed as a template writes the tarballs again (KeepBakeImages).
func (d *Driver) reclaimKeptImages() int64 {
	d.kept.mu.Lock()
	var loaded []string
	for ref, l := range d.kept.by {
		select {
		case <-l.done:
			if !l.failed {
				loaded = append(loaded, ref)
			}
		default:
		}
	}
	d.kept.mu.Unlock()
	var freed int64
	for _, ref := range loaded {
		path := filepath.Join(d.keptImagesDir(), keptImageFile(ref))
		fi, err := os.Lstat(path)
		if err != nil || !fi.Mode().IsRegular() {
			continue
		}
		if err := os.Remove(path); err != nil {
			d.log().Warn("bake.image.reclaim_failed", "image", ref, "err", err)
			continue
		}
		freed += fi.Size()
		d.log().Info("bake.image.reclaimed", "image", ref, "bytes", fi.Size())
	}
	return freed
}

// diskMargin is the free space under which no new workload is created: the
// floor plus what one more Run needs (Config.DiskPerRunBytes, one floor when
// unset: twice the floor).
func (d *Driver) diskMargin() int64 {
	if d.cfg.DiskPerRunBytes > 0 {
		return d.cfg.DiskMinFreeBytes + d.cfg.DiskPerRunBytes
	}
	return 2 * d.cfg.DiskMinFreeBytes
}

// ClaimDiskUsage is driver.DiskUsageReader's: the bytes each claim of this
// cell holds on Docker's disk, its containers' writable layers and its
// volumes (R3-03). A volume carries the claim's label when the driver made
// it, else its compose project's, whose containers carry the claim's.
func (d *Driver) ClaimDiskUsage(ctx context.Context) (map[string]int64, error) {
	du, err := d.d.DiskUsage(ctx)
	if err != nil {
		return nil, err
	}
	cellLabel, claimLabel := dockercli.LabelFromTag(driver.TagCell), dockercli.LabelFromTag(driver.TagClaim)
	out := map[string]int64{}
	claimOf := map[string]string{} // compose project -> claim
	for _, c := range du.Containers {
		claim := c.Labels[claimLabel]
		if c.Labels[cellLabel] != d.cfg.CellID || claim == "" {
			continue
		}
		out[claim] += c.Bytes
		if p := c.Labels[composeProjectLabel]; p != "" {
			claimOf[p] = claim
		}
	}
	for _, v := range du.Volumes {
		claim := ""
		if v.Labels[cellLabel] == d.cfg.CellID {
			claim = v.Labels[claimLabel]
		}
		if claim == "" {
			claim = claimOf[v.Labels[composeProjectLabel]]
		}
		if claim != "" {
			out[claim] += v.Bytes
		}
	}
	return out, nil
}

// PruneBuildCache is driver.BuildCachePruner's: the cell's own BuildKit state
// (workDir/buildkit/env/*, where the build cache lives; a state a live build
// holds stays) of the environments not used for olderThan or longer, oldest
// first. The host Docker's build cache is not the cell's (every build runs in
// the cell's own builder): it is pruned too, the records no running build
// holds, only when the operator gave the cell the host alone
// (Config.PruneHostBuildCache). On a shared host it is the customer's. It
// returns the bytes freed.
func (d *Driver) PruneBuildCache(ctx context.Context, olderThan time.Duration) (int64, error) {
	freed, err := d.states.EvictOlderThan(olderThan)
	if !d.cfg.PruneHostBuildCache {
		return freed, err
	}
	n, hostErr := d.d.BuilderPrune(ctx, olderThan)
	return freed + n, errors.Join(err, hostErr)
}

var _ driver.BuildCachePruner = (*Driver)(nil)

// dataRootRetry is how long a daemon that did not say its data root is left
// before it is asked again.
const dataRootRetry = time.Minute

// dataRootCache is Docker's data root as the daemon said it: diskShort runs
// every 2 s of every running build and on every Create, and the root does
// not change while the daemon runs, so one docker info answers them all
// (N2).
type dataRootCache struct {
	mu     sync.Mutex
	root   string
	failed time.Time
}

// dataRootOf is Docker's data root, "" while the daemon does not say it.
func (d *Driver) dataRootOf(ctx context.Context) string {
	c := &d.dataRoot
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.root != "" || !c.failed.IsZero() && d.clock.Now().Sub(c.failed) < dataRootRetry {
		return c.root
	}
	root, err := d.d.DataRoot(ctx)
	if err != nil || root == "" {
		c.failed = d.clock.Now()
		return ""
	}
	c.root = root
	return root
}

// Keep every generation and its seeded volumes for later pinned claims.
// Machines have their own tags. A later build can rebuild an evicted image.
func (d *Driver) dropBakeImages(ctx context.Context) int {
	if d.cfg.BakeAdoptOrg == "" {
		return 0
	}
	c, err := d.catalogFor(ctx)
	if err != nil || c == nil {
		return 0
	}
	var refs []string
	_ = c.Each(func(g bakecatalog.Generation, _ bool) error {
		for _, ref := range g.Images {
			refs = append(refs, ref)
		}
		return nil
	})
	sort.Strings(refs)
	dropped := 0
	for _, ref := range refs {
		if !d.kept.evict(ref) {
			continue // still loading, or already given up on
		}
		if err := d.d.RemoveImage(ctx, ref); err != nil {
			d.kept.removalFailed(ref)
			d.log().Warn("bake.image.drop_failed", "image", ref, "err", err)
			continue
		}
		dropped++
		d.log().Info("bake.image.dropped_for_disk", "image", ref)
	}
	return dropped
}

// Admissions and the watchdog share one removal. Each waiter keeps its own
// deadline and reads free space again when the driver finishes.
type bakeReclaim struct {
	mu   sync.Mutex
	done chan struct{}
}

func (d *Driver) waitForBakeReclaim(ctx context.Context, short func() bool) error {
	r := &d.bakeCleanup
	r.mu.Lock()
	done := r.done
	if done == nil {
		done = make(chan struct{})
		r.done = done
		if !d.bg.Go("bake reclaim", func(parent context.Context) error {
			defer func() {
				r.mu.Lock()
				r.done = nil
				close(done)
				r.mu.Unlock()
			}()
			deadline, cancel := context.WithTimeout(parent, bakeReclaimTimeout)
			defer cancel()
			if short() {
				// The tarballs live in the work file: Docker's disk gets
				// their room back once it is trimmed.
				if d.reclaimKeptImages() > 0 {
					d.trimDisk(deadline, "kept_images")
				}
				if short() {
					d.dropBakeImages(deadline)
				}
			}
			return nil
		}) {
			r.done = nil
			r.mu.Unlock()
			return context.Canceled
		}
	}
	r.mu.Unlock()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-done:
		return nil
	}
}
