package dockergvisor

import (
	"context"
	"errors"
	"net"
	"sync"
	"time"
)

// A build that uses the image store's cache (its builder imports and exports through the registry, or the cell pulls
// main's export) first asks whether the store answers at all. A store the host cannot reach cost each build the
// builder's retries of its export, about 141 s, before "network is unreachable" (dev 2026-12-16), and the next build
// paid them again. The answer is kept per store host for storeReachMemory, so the store is asked, and its silence
// logged, once per window, and a build never waits more than storeReachTimeout on it. A store that did not answer
// leaves the build without the remote cache: it runs on the environment's state, or cold, and its boot step says the
// cache was not saved.

const (
	// storeReachTimeout bounds the connect to the store.
	storeReachTimeout = 3 * time.Second
	// storeReachMemory is how long an answer is kept per store host.
	storeReachMemory = 5 * time.Minute
)

// errStoreUnreachable is a pull the cell did not try: the store did not answer within the window.
var errStoreUnreachable = errors.New("dockergvisor: the image store did not answer")

// storeDialer dials the image store in production.
var storeDialer = &net.Dialer{Timeout: storeReachTimeout}

type storeReach struct {
	mu   sync.Mutex
	seen map[string]storeAnswer
}

type storeAnswer struct {
	ok bool
	at time.Time
}

// storeReachable is whether the store at host (host[:port] of the grant's endpoint; port 443, or 80 for http) took a
// TCP connection within storeReachTimeout, as last seen within storeReachMemory. Builds of one window share the
// answer; a store that did not answer is logged once per window (build.cache.store_unreachable).
func (d *Driver) storeReachable(ctx context.Context, host string, insecure bool) bool {
	now := d.clock.Now()
	d.storeReach.mu.Lock()
	if a, ok := d.storeReach.seen[host]; ok && now.Sub(a.at) < storeReachMemory {
		d.storeReach.mu.Unlock()
		return a.ok
	}
	d.storeReach.mu.Unlock()
	addr := host
	if _, _, err := net.SplitHostPort(host); err != nil {
		port := "443"
		if insecure {
			port = "80"
		}
		addr = net.JoinHostPort(host, port)
	}
	dial := storeDialer.DialContext
	if d.hooks != nil && d.hooks.dialStore != nil {
		dial = d.hooks.dialStore
	}
	dctx, cancel := context.WithTimeout(ctx, storeReachTimeout)
	conn, err := dial(dctx, "tcp", addr)
	cancel()
	ok := err == nil
	if ok {
		_ = conn.Close()
	}
	if !ok && ctx.Err() != nil {
		// The caller gave up, which says nothing about the store: not remembered.
		return false
	}
	d.storeReach.mu.Lock()
	if d.storeReach.seen == nil {
		d.storeReach.seen = map[string]storeAnswer{}
	}
	d.storeReach.seen[host] = storeAnswer{ok: ok, at: now}
	d.storeReach.mu.Unlock()
	if !ok {
		d.log().Warn("build.cache.store_unreachable", "store", host, "err", firstLine(err), "skippedFor", storeReachMemory.String())
	}
	return ok
}
