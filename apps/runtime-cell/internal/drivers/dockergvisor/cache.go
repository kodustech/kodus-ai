package dockergvisor

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/drivers/dockergvisor/buildstate"
)

// The build cache goes one way, as the images do (S-52). Every build reads
// its environment's cache, mounted read-only; only a setup machine's builds
// write theirs, into a directory of the machine's, and a bake of that
// machine (or, for the default branch's setup, the build's own end) makes
// it the environment's. A PR build reads the default branch's layers and
// can never put one of its own where a later setup or bake would take it.

// envCell is the cell id an environment's build cache, state and registry seed
// are keyed by: the cell that made them. A host made from a template adopts the
// template's bake catalog, whose owner is the template's cell, so the cache the
// template's setup left on the copied disk is found under that id, not under
// this host's own. Only an adopted catalog changes it, and the org is the one
// the hub bound the host to (BakeAdoptOrg); every key also carries the org.
func (d *Driver) envCell(ctx context.Context) string {
	if d.cfg.BakeAdoptOrg != "" {
		// Not adopted: every key falls back to this host's own id and the
		// build runs cold beside the template's state (build.state.missing).
		// Said once, so a cold PR build names its cause.
		if _, err := d.catalogFor(ctx); err != nil && d.adoptWarned.CompareAndSwap(false, true) {
			d.log().Warn("bake.catalog.adopt_failed", "cell", d.cfg.CellID, "org", d.cfg.BakeAdoptOrg, "err", err)
		}
	}
	return d.bakeCell()
}

// envKey names an environment's directories under the cache, state and registry roots.
func (d *Driver) envKey(ctx context.Context, org, env string) string {
	return buildstate.EnvKey(d.envCell(ctx), org, env)
}

// envCacheDir is where an environment keeps the build cache of a service.
func (d *Driver) envCacheDir(ctx context.Context, org, env, service string) string {
	return filepath.Join(d.workDir(), "cache", "env", d.envKey(ctx, org, env), service)
}

// machineCacheDir is where a setup machine's build of a service writes its cache.
func (d *Driver) machineCacheDir(machine, service string) string {
	return filepath.Join(d.workDir(), "cache", "machine", machine, service)
}

// writableCache makes the setup machine's cache directory for a service,
// empty and the builder's alone (hostdirs.go).
func (d *Driver) writableCache(machine, service string) (string, error) {
	dir := d.machineCacheDir(machine, service)
	if err := os.RemoveAll(dir); err != nil {
		return "", err
	}
	return dir, d.dirs.builderDir(dir)
}

// promoteCache makes a finished setup build's cache of a service the
// environment's.
func (d *Driver) promoteCache(ctx context.Context, from, org, env, service string) error {
	return d.caches.Promote(from, d.envCacheDir(ctx, org, env, service))
}

// removeMachineCache drops what a machine's builds wrote and no bake took.
func (d *Driver) removeMachineCache(machine string) error {
	return os.RemoveAll(filepath.Join(d.workDir(), "cache", "machine", machine))
}

// evictCaches keeps the exported caches under the disk floor the states
// keep (Config.BuildStateMinFreeBytes): once the sweep has evicted every
// state it could and the disk is still below the floor, it drops exported
// caches no build reads. Those of an environment whose state is still on the
// cell go first (the state holds the same layers and its cache mounts too),
// then the least recently promoted; a cache whose state is gone is the warm
// start of that environment's next builds, so it goes last.
func (d *Driver) evictCaches() error {
	floor := d.cfg.BuildStateMinFreeBytes
	if floor <= 0 {
		return nil
	}
	free := buildstate.FreeBytes
	if d.hooks != nil && d.hooks.freeBytes != nil {
		free = d.hooks.freeBytes
	}
	root := filepath.Join(d.workDir(), "cache")
	// A host made from a template has no cache directory until its first
	// build exports one, and statfs fails with a bare ENOENT on it: with no
	// directory there is no cache to evict.
	if _, err := os.Stat(root); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if n, err := free(root); err != nil || n >= floor {
		return wrapFree(root, err)
	}
	all := d.caches.Current()
	// The states' directories are EnvKey too (buildstate, under buildkit/env).
	hasState := map[string]bool{}
	for _, c := range all {
		if _, err := os.Stat(filepath.Join(d.workDir(), "buildkit", "env", c.Env)); err == nil {
			hasState[c.Env] = true
		}
	}
	sort.SliceStable(all, func(i, j int) bool {
		if hasState[all[i].Env] != hasState[all[j].Env] {
			return hasState[all[i].Env]
		}
		return all[i].Promoted.Before(all[j].Promoted)
	})
	for _, c := range all {
		if n, err := free(root); err != nil || n >= floor {
			return wrapFree(root, err)
		}
		dropped, err := d.caches.Drop(c.Dir)
		if err != nil {
			return err
		}
		if dropped {
			d.log().Info("build.cache.evicted", "env", c.Env, "service", filepath.Base(c.Dir), "promoted", c.Promoted, "stateKept", hasState[c.Env])
		}
	}
	return nil
}

// wrapFree names the path whose free space could not be read: statfs's own
// error carries none.
func wrapFree(path string, err error) error {
	if err == nil {
		return nil
	}
	return fmt.Errorf("evict caches: free space of %s: %w", path, err)
}
