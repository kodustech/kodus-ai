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
	floor := d.cfg.DiskMinFreeBytes
	if floor <= 0 {
		return nil
	}
	free := buildstate.FreeBytes
	if d.hooks != nil && d.hooks.freeBytes != nil {
		free = d.hooks.freeBytes
	}
	margin := d.diskMargin()
	disks := []struct{ what, path string }{{"the cell's work disk", d.workDir()}}
	if root := d.dataRootOf(ctx); root != "" {
		disks = append(disks, struct{ what, path string }{"Docker's disk", root})
	}
	short := func() (string, int64) {
		for _, disk := range disks {
			if n, err := free(disk.path); err == nil && n < margin {
				return disk.what, n
			}
		}
		return "", 0
	}
	what, n := short()
	if what != "" && d.reclaimKeptImages() > 0 {
		// A host made from a template holds its bakes' images twice: loaded in
		// Docker and as the template's tarballs. The copies Docker holds go
		// before a workload is refused or a build stopped.
		what, n = short()
	}
	if what != "" && d.retireIdleBakes(ctx) > 0 {
		what, n = short()
	}
	if what != "" && d.dropHeldBakeImages(ctx) > 0 {
		what, n = short()
	}
	if what != "" {
		return fmt.Errorf("%w: %s has %d MiB free, under the %d MiB margin above the cell's floor", driver.ErrDiskCapacity, what, n>>20, margin>>20)
	}
	return nil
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

// retireIdleBakes retires every bake generation no claim holds and removes
// its images, on a fleet host bound to one org (Config.BakeAdoptOrg) only,
// and returns how many it retired. It runs once the template's tarballs went
// and the disk is still short: a host made from the template holds the
// template's images in Docker (21 GB for one project on dev, 2026-12-11),
// and a pull request that changed its lockfile rebuilt every layer past the
// install and could not load its own image beside them on the 100 GB disk
// (cell_disk_full, image_load). Such a VM serves one org's Runs and is
// destroyed after them: a later claim that pins the retired bake builds
// (ErrBakeDataUnavailable) instead of failing on the disk. A generation a
// claim holds (one booting from it) stays.
func (d *Driver) retireIdleBakes(ctx context.Context) int {
	if d.cfg.BakeAdoptOrg == "" {
		return 0
	}
	c, err := d.catalogFor(ctx)
	if err != nil || c == nil {
		return 0
	}
	var ids []string
	_ = c.Each(func(g bakecatalog.Generation, _ bool) error {
		ids = append(ids, g.ID)
		return nil
	})
	retired := 0
	for _, id := range ids {
		if c.Retire(id) {
			retired++
			d.log().Info("bake.generation.retired_for_disk", "generation", id)
		} else {
			d.log().Warn("bake.generation.kept_under_disk_margin", "generation", id, "reason", "held by a claim")
		}
	}
	if retired > 0 {
		if err := d.pruneGenerations(ctx); err != nil {
			d.log().Warn("bake.generation.prune_failed", "err", err)
		}
	}
	return retired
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

// dropHeldBakeImages removes from Docker the images of the bakes claims still
// hold, on a fleet host bound to one org only, and returns how many it removed.
// A pull request's claim pins its environment's bake for its whole life, so
// retireIdleBakes cannot touch it, yet a build that missed the bake (a lockfile
// change: dev 2026-12-11) never reads its images: the 18.7 GB stayed in Docker
// beside the PR's own image and the build was stopped (cell_disk_full). A
// machine that reused a bake image tagged it with its own name (buildUnit), so
// removing the bake's reference frees only what no machine uses. Each removed
// image is recorded as given up on (keptLoads): a later build that would reuse
// it builds instead (BakeMissImageGone), never ErrBakeDataUnavailable.
func (d *Driver) dropHeldBakeImages(ctx context.Context) int {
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
		if d.keptUnready(ref) {
			continue // still loading, or already given up on
		}
		d.kept.begin("", ref)
		d.kept.finish(ref, true)
		if err := d.d.RemoveImage(ctx, ref); err != nil {
			d.log().Warn("bake.image.drop_failed", "image", ref, "err", err)
			continue
		}
		dropped++
		d.log().Info("bake.image.dropped_for_disk", "image", ref)
	}
	return dropped
}
