package dockergvisor

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/drivers/dockergvisor/remotecache"
)

// The build cache off the cell (docs/runtime/build-cache.md). The
// environment's BuildKit state stays the fast path; the disk floor may evict
// it (buildstate), and then every build of the environment ran cold until a
// setup again. With a remote store set (Config.BuildCacheRemote):
//
//   - the default branch's setup also exports its cache (mode=max) when it
//     seeds the state, and the cell pushes it, off the setup's path, to the
//     org's repository of the environment (remotecache.Key);
//   - a build that has neither the state nor an exported cache on this cell
//     pulls it into a generation of the environment's exported cache and
//     imports it; so does a seed whose state is new (evicted, or a cell that
//     never had it).
//
// Without the flag, a claim whose image-store grant has cache scope gets the
// same pull with the grant (cache_grant_pull.go) when its builder does not
// hold the credential. The builder never sees the store: the cell moves the
// files. Only a seeding
// setup pushes (S-52): a pull request reads the default branch's layers and
// writes nothing that outlives it.

// mayWriteRemoteCache is the one rule for writing the store's build cache
// (S-52): only a setup of the default branch writes it (setup and seeds; the
// agent refuses seeds on a PR side, acquire.go). A pull request's build reads
// main's cache and writes nothing to the store, and a setup that does not seed
// (a bake's builds) keeps its cache on the cell. Reads are never gated here:
// the hub's grant scopes them to the org.
func mayWriteRemoteCache(m machineState) bool { return m.setup && m.seeds }

// remoteCache is what the driver needs of the store; remotecache.Registry
// implements it.
type remoteCache interface {
	Push(ctx context.Context, k remotecache.Key, dir string) (remotecache.Stats, error)
	Pull(ctx context.Context, k remotecache.Key, dir string) (remotecache.Stats, error)
}

// remotePushTimeout bounds one background push.
const remotePushTimeout = 30 * time.Minute

// remoteTransfers keeps one pull per environment's service at a time (a
// second build waits for it and reads what it pulled) and tracks the pushes,
// so a stopping cell can wait for them.
type remoteTransfers struct {
	mu      sync.Mutex
	pulling map[string]chan struct{}
	pushes  sync.WaitGroup
	seq     int
}

func (d *Driver) remoteKey(org, env, service string) remotecache.Key {
	return remotecache.Key{Org: org, Env: env, Service: service}
}

// cacheSource is one place the cell pulls an environment's cache from into
// dir (which must not exist), as a BuildKit local cache.
type cacheSource struct {
	name string
	pull func(ctx context.Context, dir string) (remotecache.Stats, error)
}

// cacheSources are where the cell may pull the machine's cache from, in
// order: the flag's store, then the claim's grant when the builder does not
// hold it (cache_grant_pull.go). The builder never sees either.
func (d *Driver) cacheSources(machine, org, env, service string) []cacheSource {
	var out []cacheSource
	if d.remote != nil {
		out = append(out, cacheSource{"flag", func(ctx context.Context, dir string) (remotecache.Stats, error) {
			return d.remote.Pull(ctx, d.remoteKey(org, env, service), dir)
		}})
	}
	if creds, repo, ok := d.cellGrantOf(machine); ok {
		out = append(out, cacheSource{"grant", func(ctx context.Context, dir string) (remotecache.Stats, error) {
			// A store the host cannot reach is not waited on (store_reach.go): the build runs cold at once.
			if base, err := grantCacheBase(creds.Current()); err == nil && !d.storeReachable(ctx, base.Host, base.Scheme == "http") {
				return remotecache.Stats{}, errStoreUnreachable
			}
			return pullGrantCache(ctx, creds, repo, service, dir)
		}})
	}
	return out
}

// pullRemote makes the remote cache of (org, env, service) the environment's
// exported cache on this cell, unless one is already there. It returns
// whether it pulled one; a failure is logged and the build runs as it would
// have (cold).
func (d *Driver) pullRemote(ctx context.Context, machine, org, env, service string) bool {
	if org == "" || env == "" {
		return false
	}
	sources := d.cacheSources(machine, org, env, service)
	if len(sources) == 0 {
		return false
	}
	dir := d.envCacheDir(ctx, org, env, service)
	for {
		d.transfers.mu.Lock()
		if d.transfers.pulling == nil {
			d.transfers.pulling = map[string]chan struct{}{}
		}
		wait, busy := d.transfers.pulling[dir]
		if !busy {
			done := make(chan struct{})
			d.transfers.pulling[dir] = done
			d.transfers.mu.Unlock()
			defer func() { //nolint:gocritic // deferInLoop: runs once, the loop breaks right after
				d.transfers.mu.Lock()
				delete(d.transfers.pulling, dir)
				d.transfers.mu.Unlock()
				close(done)
			}()
			break
		}
		d.transfers.mu.Unlock()
		select {
		case <-wait:
		case <-ctx.Done():
			return false
		}
	}
	// Another build pulled it while this one waited.
	if gen, release := d.caches.Acquire(dir); gen != "" {
		release()
		return true
	}
	for _, src := range sources {
		if d.pullFrom(ctx, machine, service, dir, src) {
			return true
		}
	}
	return false
}

// pullFrom pulls one source's cache into the environment's exported cache dir.
func (d *Driver) pullFrom(ctx context.Context, machine, service, dir string, src cacheSource) bool {
	d.transfers.mu.Lock()
	d.transfers.seq++
	tmp := filepath.Join(d.workDir(), "cache", "pull", machine+"-"+service+"-"+strconv.Itoa(d.transfers.seq))
	d.transfers.mu.Unlock()
	log := d.log().With("machine", machine, "service", service, "from", src.name)
	if err := os.MkdirAll(filepath.Dir(tmp), 0o700); err != nil {
		log.Warn("build.cache.remote.pull_failed", "err", err)
		return false
	}
	defer func() { _ = os.RemoveAll(tmp) }()
	pctx, cancel := context.WithTimeout(ctx, remotecache.DefaultPullTimeout)
	defer cancel()
	began := time.Now()
	st, err := src.pull(pctx, tmp)
	switch {
	case errors.Is(err, remotecache.ErrNotFound):
		log.Info("build.cache.remote.none")
		return false
	case err != nil:
		log.Warn("build.cache.remote.pull_failed", "ms", time.Since(began).Milliseconds(), "err", err)
		return false
	}
	// The builder reads it read-only, as its own export: every entry the
	// builder's (the pull wrote only directories and regular files).
	if err := d.builderOwnedTree(tmp); err != nil {
		log.Warn("build.cache.remote.pull_failed", "err", err)
		return false
	}
	if err := d.caches.Promote(tmp, dir); err != nil {
		log.Warn("build.cache.remote.pull_failed", "err", err)
		return false
	}
	log.Info("build.cache.remote.pulled", "blobs", st.Blobs, "bytes", st.Bytes, "ms", time.Since(began).Milliseconds())
	return true
}

// pushRemote sends a seeding setup's exported cache in dir to the store, off
// the build's path, then calls done (which removes or releases dir).
func (d *Driver) pushRemote(machine, org, env, service, dir string, done func()) {
	if d.remote == nil || org == "" || env == "" || !mayWriteRemoteCache(d.peek(machine)) {
		done()
		return
	}
	d.transfers.pushes.Add(1)
	// The driver's lifetime, not the build's: Shutdown waits for the push,
	// then ends it at its deadline.
	if !d.bg.Go("build cache push", func(life context.Context) error {
		defer d.transfers.pushes.Done()
		defer done()
		ctx, cancel := context.WithTimeout(life, remotePushTimeout)
		defer cancel()
		began := time.Now()
		st, err := d.remote.Push(ctx, d.remoteKey(org, env, service), dir)
		if err != nil {
			d.log().Warn("build.cache.remote.push_failed", "machine", machine, "service", service, "ms", time.Since(began).Milliseconds(), "err", err)
			return nil
		}
		d.log().Info("build.cache.remote.pushed", "machine", machine, "service", service, "blobs", st.Blobs, "bytes", st.Bytes,
			"sentBlobs", st.Moved, "sentBytes", st.MovedBytes, "ms", time.Since(began).Milliseconds())
		return nil
	}) {
		d.log().Info("build.cache.remote.push_skipped", "machine", machine, "service", service, "why", "the driver is closing")
		d.transfers.pushes.Done()
		done()
	}
}

// builderOwnedTree gives a tree the cell wrote to the builder's uid.
func (d *Driver) builderOwnedTree(root string) error {
	return filepath.WalkDir(root, func(p string, e os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !e.IsDir() && !e.Type().IsRegular() {
			return errors.New("dockergvisor: a pulled cache holds a file that is not regular")
		}
		return d.dirs.chown(p, d.dirs.uid, d.dirs.gid)
	})
}

// WaitRemotePushes returns once every background push has ended (a test, a
// cell that stops).
func (d *Driver) WaitRemotePushes() { d.transfers.pushes.Wait() }
