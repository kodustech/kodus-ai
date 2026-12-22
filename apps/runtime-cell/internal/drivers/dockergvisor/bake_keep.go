package dockergvisor

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/bakecatalog"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/dockercli"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
)

// A provider's saved snapshot may keep a host's files, the cell's state directory
// among them, but not Docker's image store: one provider (dev, until 2026-12) wrote
// some images as tarballs by rules of its own and loaded them back on the new host. On dev (2026-11-29) it
// left a template's bake image out, so every Run host made from the template
// found the catalog naming an image Docker did not have, retired the bake and
// built the environment again (20 min instead of seconds). A template's cell
// therefore keeps its bakes' images itself, docker save tarballs next to the
// catalog, before its host is sealed (KeepBakeImages), and a host that adopts
// the catalog loads the ones its Docker lacks (startKeptLoads), in the
// background: the cell connects first and a claim waits for the images it uses.

// bakeCatalogRoot is the directory of the bake catalog: the state directory's
// bakes, else the work directory's.
func (d *Driver) bakeCatalogRoot() string {
	if d.cfg.BakeStateDir != "" {
		return d.cfg.BakeStateDir
	}
	return filepath.Join(d.workDir(), "bake-catalog")
}

// keptImagesDir holds a template's bake images, one tarball per image.
func (d *Driver) keptImagesDir() string {
	return filepath.Join(d.bakeCatalogRoot(), "images")
}

// keptImageFile names an image's tarball by a hash of its ref: a ref holds
// slashes and a colon.
func keptImageFile(ref string) string {
	sum := sha256.Sum256([]byte(ref))
	return hex.EncodeToString(sum[:16]) + ".tar"
}

// KeepBakeImages writes a tarball of every image the catalog's bakes name that
// has none yet, and removes the tarballs (and unfinished writes) of images no
// bake names any more. The current generations' images go first and a failed
// one does not stop the rest (an older bake's image Docker lost must not cost
// the current one). It returns how many tarballs it wrote and every failure,
// joined. Kept counts every tarball present when it ends, written now or
// before; Wanted the images the catalog names: Kept 0 with Wanted above 0 is a
// template with no image (the seal reports it, the fleet refuses to promote it).
func (d *Driver) KeepBakeImages(ctx context.Context) (driver.BakeImagesKept, error) {
	var out driver.BakeImagesKept
	// The seal saves the build state's spare views too (buildstate.SealSpares): a host made from the template then
	// starts its first build without cloning the state, a walk of cold reads on a restored disk. Best effort: without
	// one the build clones as before.
	if d.states != nil {
		n, err := d.states.SealSpares()
		d.log().Info("build.state.spares_sealed", "spares", n, "err", err)
	}
	// Before the images are written out: reading them back is no part of a boot.
	if d.cfg.DiskRecorder != nil {
		d.cfg.DiskRecorder.Save()
	}
	c, err := d.catalogFor(ctx)
	if err != nil {
		return out, err
	}
	want := map[string]string{}
	var order []string // current generations' images first
	add := func(g bakecatalog.Generation) {
		refs := make([]string, 0, len(g.Images))
		for _, ref := range g.Images {
			refs = append(refs, ref)
		}
		sort.Strings(refs)
		for _, ref := range refs {
			if file := keptImageFile(ref); want[file] == "" {
				want[file] = ref
				order = append(order, file)
			}
		}
	}
	var older []bakecatalog.Generation
	if err := c.Each(func(g bakecatalog.Generation, current bool) error {
		d.logGeneration("seal", g, current)
		if current {
			add(g)
		} else {
			older = append(older, g)
		}
		return nil
	}); err != nil {
		return out, err
	}
	for i := range older {
		add(older[i])
	}
	out.Wanted = len(order)
	dir := d.keptImagesDir()
	if err := d.dirs.privateRoot(dir); err != nil {
		return out, err
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return out, fmt.Errorf("dockergvisor: kept bake images: %w", err)
	}
	for _, e := range entries {
		if _, ok := want[e.Name()]; !ok {
			if err := os.RemoveAll(filepath.Join(dir, e.Name())); err != nil {
				return out, fmt.Errorf("dockergvisor: kept bake images: %w", err)
			}
		}
	}
	var errs []error
	for _, file := range order {
		ref, path := want[file], filepath.Join(dir, file)
		if fi, err := os.Stat(path); err == nil && fi.Mode().IsRegular() && fi.Size() > 0 {
			out.Kept++
			continue
		}
		part := path + ".part"
		if err := d.d.SaveImage(ctx, ref, part); err != nil {
			_ = os.Remove(part)
			errs = append(errs, fmt.Errorf("dockergvisor: keep bake image %s: %w", ref, err))
			continue
		}
		if err := os.Rename(part, path); err != nil {
			_ = os.Remove(part)
			errs = append(errs, fmt.Errorf("dockergvisor: keep bake image %s: %w", ref, err))
			continue
		}
		out.Wrote++
		out.Kept++
	}
	return out, errors.Join(errs...)
}

// keptLoad is one adopted bake image's load: pending until done is closed,
// then loaded or, with failed set, one that never came.
type keptLoad struct {
	repo         string
	done         chan struct{}
	failed       bool
	retryRemoval bool // guarded by keptLoads.mu, independent of the rebuild marker
}

// keptLoads is what the cell knows of the bake images it is bringing back in
// the background. The zero value is ready; an image it holds no record of is
// not one the cell is loading.
type keptLoads struct {
	mu sync.Mutex
	by map[string]*keptLoad
}

func (k *keptLoads) begin(repo, ref string) {
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.by == nil {
		k.by = map[string]*keptLoad{}
	}
	if _, ok := k.by[ref]; !ok {
		k.by[ref] = &keptLoad{repo: repo, done: make(chan struct{})}
	}
}

func (k *keptLoads) get(ref string) *keptLoad {
	k.mu.Lock()
	defer k.mu.Unlock()
	return k.by[ref]
}

func (k *keptLoads) finish(ref string, failed bool) {
	k.mu.Lock()
	l := k.by[ref]
	k.mu.Unlock()
	if l == nil {
		return
	}
	select {
	case <-l.done:
	default:
		l.failed = failed
		close(l.done)
	}
}

// Replace a completed load atomically. Readers may still hold the old record.
func (k *keptLoads) evict(ref string) bool {
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.by == nil {
		k.by = map[string]*keptLoad{}
	}
	l := &keptLoad{done: make(chan struct{}), failed: true}
	if old := k.by[ref]; old != nil {
		select {
		case <-old.done:
			if old.failed && !old.retryRemoval {
				return false
			}
			l.repo = old.repo
		default:
			return false
		}
	}
	close(l.done)
	k.by[ref] = l
	return true
}

// A failed removal may have reached Docker. Keep rebuilding on a miss
// while allowing the next reclaim to retry the idempotent removal.
func (k *keptLoads) removalFailed(ref string) {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.by[ref].retryRemoval = true
}

// keptUnready is whether ref is an image the cell is still loading or gave
// up on: verifyGeneration does not hold a bake to it.
func (d *Driver) keptUnready(ref string) bool {
	l := d.kept.get(ref)
	if l == nil {
		return false
	}
	select {
	case <-l.done:
		return l.failed
	default:
		return true
	}
}

// keptFailed is whether the cell gave up loading ref.
func (d *Driver) keptFailed(ref string) bool {
	l := d.kept.get(ref)
	if l == nil {
		return false
	}
	select {
	case <-l.done:
		return l.failed
	default:
		return false
	}
}

// keptWaitBound is how long a claim waits for a kept image still loading
// (docker load of a multi-GB tarball took ~2 minutes on dev). It exceeds the
// loads (serial, a few minutes each) plus the one shared adoptWait after them,
// so an image given up on yields a build and only a load genuinely still
// running at the bound is ErrBakeDataUnavailable.
const keptWaitBound = 20 * time.Minute

// awaitKeptImages blocks until every image g names that the cell is loading
// in the background is loaded or given up on. A claim never reads a bake
// image before this returns; one given up on is built instead (build). A
// load still running at the bound is ErrBakeDataUnavailable, never a boot
// from an image that is not there.
func (d *Driver) awaitKeptImages(ctx context.Context, g bakecatalog.Generation) error {
	var timer *time.Timer
	defer func() {
		if timer != nil {
			timer.Stop()
		}
	}()
	for _, ref := range g.Images {
		l := d.kept.get(ref)
		if l == nil {
			continue
		}
		select {
		case <-l.done:
			continue
		default:
		}
		if timer == nil {
			bound := keptWaitBound
			if d.hooks != nil && d.hooks.keptWait > 0 {
				bound = d.hooks.keptWait
			}
			timer = time.NewTimer(bound)
		}
		select {
		case <-l.done:
		case <-ctx.Done():
			return context.Cause(ctx)
		case <-timer.C:
			return ErrBakeDataUnavailable
		}
	}
	return nil
}

// startKeptLoads brings the images an adopted catalog names (want: repository
// to refs) back in the background, so the cell can connect first: from the
// template's tarballs when Docker lacks them, and by waiting, up to adoptWait,
// for a host provider that loads a disk's images itself. Each image is ready
// (or given up on) on its own; claims wait for the ones they use
// (awaitKeptImages).
func (d *Driver) startKeptLoads(want map[string][]string) {
	type item = struct{ repo, ref string }
	var items []item
	for repo, refs := range want {
		for _, ref := range refs {
			items = append(items, item{repo, ref})
		}
	}
	if len(items) == 0 {
		return
	}
	sort.Slice(items, func(i, j int) bool { return items[i].ref < items[j].ref })
	for _, it := range items {
		d.kept.begin(it.repo, it.ref)
	}
	if !d.bg.Go("kept bake images", func(life context.Context) error {
		// Tarballs first, each image ready the moment Docker lists it; the
		// ones still missing then share ONE adoptWait (a host provider
		// loading a disk's images does so for all of them at once), so an
		// image that never comes delays neither a later tarball nor the
		// give-up of the others.
		var waiting []item
		for _, it := range items {
			d.loadKeptImage(life, it.repo, it.ref)
			if ok, err := d.imageListed(life, it.repo, it.ref); err == nil && ok {
				d.kept.finish(it.ref, false)
			} else {
				waiting = append(waiting, it)
			}
		}
		d.awaitKeptListed(life, waiting)
		return nil
	}) {
		for _, it := range items {
			d.kept.finish(it.ref, true)
		}
	}
}

func (d *Driver) imageListed(ctx context.Context, repo, ref string) (bool, error) {
	have, err := d.d.ImageRefs(ctx, repo)
	if err != nil {
		return false, err
	}
	return slices.Contains(have, ref), nil
}

// awaitKeptListed polls until Docker lists each of items, up to one adoptWait
// for all of them: an image is ready the moment it lists and given up on at
// the deadline (or when ctx ends).
func (d *Driver) awaitKeptListed(ctx context.Context, items []struct{ repo, ref string }) {
	wait, every := adoptWait, adoptPollEvery
	if d.hooks != nil && d.hooks.adoptWait > 0 {
		wait = d.hooks.adoptWait
	}
	if d.hooks != nil && d.hooks.adoptPollEvery > 0 {
		every = d.hooks.adoptPollEvery
	}
	deadline := time.NewTimer(wait)
	defer deadline.Stop()
	for len(items) > 0 {
		rest := items[:0]
		for _, it := range items {
			if ok, err := d.imageListed(ctx, it.repo, it.ref); err == nil && ok {
				d.kept.finish(it.ref, false)
			} else {
				rest = append(rest, it)
			}
		}
		items = rest
		if len(items) == 0 {
			return
		}
		select {
		case <-ctx.Done():
		case <-deadline.C:
			for _, it := range items {
				d.log().Warn("bake.image.missing", "image", it.ref, "waitedMs", wait.Milliseconds())
			}
		case <-time.After(every):
			continue
		}
		for _, it := range items {
			d.kept.finish(it.ref, true)
		}
		return
	}
}

// loadKeptImage loads ref from the template's tarball when Docker does not
// hold it. An image with no tarball, or one that fails to load, is left to
// the wait for the disk (awaitImageListed): never a reason to stop.
func (d *Driver) loadKeptImage(ctx context.Context, repo, ref string) {
	if listed, err := d.imageListed(ctx, repo, ref); err != nil {
		d.log().Warn("bake.image.load_failed", "repo", repo, "err", err)
		return
	} else if listed {
		return
	}
	path := filepath.Join(d.keptImagesDir(), keptImageFile(ref))
	if _, err := os.Stat(path); err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			d.log().Warn("bake.image.load_failed", "image", ref, "err", err)
		}
		return
	}
	at := d.clock.Now()
	if err := d.d.LoadImage(ctx, dockercli.ImageLoad{Tarball: path, Tag: ref, MaxBytes: d.maxImageBytes()}); err != nil {
		d.log().Warn("bake.image.load_failed", "image", ref, "err", strings.TrimSpace(err.Error()))
		return
	}
	d.log().Info("bake.image.loaded", "image", ref, "ms", d.clock.Now().Sub(at).Milliseconds())
}
