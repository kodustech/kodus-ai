package dockergvisor

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/clock"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
)

// The goal (dev 2026-12-16): an image store the host cannot reach costs a build at most the connect bound, never the
// builder's minutes of export retries; it is asked and logged once per window, and the build runs without the remote
// cache, its boot step saying the cache was not saved.
func TestAStoreTheHostCannotReachIsNotHandedToTheBuilderAndIsAskedOncePerWindow(t *testing.T) {
	d, docker := bakeDriver(t)
	clk := clock.NewFake(time.Date(2026, 12, 16, 12, 0, 0, 0, time.UTC))
	d.clock = clk
	var logs bytes.Buffer
	d.cfg.Log = slog.New(slog.NewJSONHandler(&logs, nil))
	var dials atomic.Int32
	d.hooksForTest().dialStore = func(context.Context, string, string) (net.Conn, error) {
		dials.Add(1)
		return nil, errors.New("connect: network is unreachable")
	}
	start := time.Now()
	got := bootWithGrant(t, d, docker, "claim-setup", cacheCreds(cacheToken, true), true)
	if got.RemoteCacheTo != "" || got.RemoteCacheFrom != "" || got.DockerConfig != "" {
		t.Fatalf("an unreachable store reached the builder: import %q export %q config %q", got.RemoteCacheFrom, got.RemoteCacheTo, got.DockerConfig)
	}
	got = bootWithGrant(t, d, docker, "claim-setup-2", cacheCreds(cacheToken, true), true)
	if got.RemoteCacheTo != "" || dials.Load() != 1 {
		t.Fatalf("the second build in the window: export %q, dials %d", got.RemoteCacheTo, dials.Load())
	}
	if n := strings.Count(logs.String(), "build.cache.store_unreachable"); n != 1 {
		t.Fatalf("said %d times in the window:\n%s", n, logs.String())
	}
	if time.Since(start) > 10*time.Second {
		t.Fatalf("waited %s on a store that did not answer", time.Since(start))
	}
	// Past the window, the store is asked again, and a store that answers is used.
	clk.Advance(storeReachMemory + time.Second)
	d.hooksForTest().dialStore = storeAnswers
	got = bootWithGrant(t, d, docker, "claim-setup-3", cacheCreds(cacheToken, true), true)
	if got.RemoteCacheTo == "" {
		t.Fatal("a store that answers again was not used")
	}
}

// The connect is bounded: a store whose packets are dropped is given up on at storeReachTimeout.
func TestTheStoreCheckIsBoundedByItsTimeout(t *testing.T) {
	d, _ := bakeDriver(t)
	d.hooksForTest().dialStore = func(ctx context.Context, _, _ string) (net.Conn, error) {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	start := time.Now()
	if d.storeReachable(context.Background(), "store.example:5000", false) {
		t.Fatal("a silent store read as reachable")
	}
	if took := time.Since(start); took > storeReachTimeout+2*time.Second {
		t.Fatalf("took %s", took)
	}
}

// A pull request's build reads main's cache through the cell's own pull; a store that does not answer is not waited on.
func TestTheCellsPullSkipsAStoreThatDoesNotAnswer(t *testing.T) {
	d, _ := bakeDriver(t)
	d.hooksForTest().dialStore = func(context.Context, string, string) (net.Conn, error) {
		return nil, errors.New("connect: network is unreachable")
	}
	ref := machine("claim-pr-pull", bakeEnv)
	d.bindPRStore(ref, driver.UpRequest{Ref: ref, ImageStore: cacheCreds(cacheToken, false)})
	sources := d.cacheSources(ref.MachineID, bakeOrg, bakeEnv, "api")
	if len(sources) != 1 || sources[0].name != "grant" {
		t.Fatalf("sources %v", sources)
	}
	if _, err := sources[0].pull(context.Background(), t.TempDir()+"/x"); !errors.Is(err, errStoreUnreachable) {
		t.Fatalf("err = %v", err)
	}
}

// A check the caller gave up on says nothing about the store: the next build asks again rather than skip the cache.
func TestACanceledStoreCheckIsNotRemembered(t *testing.T) {
	d, _ := bakeDriver(t)
	d.hooksForTest().dialStore = func(ctx context.Context, _, _ string) (net.Conn, error) {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if d.storeReachable(ctx, "store.example:5000", false) {
		t.Fatal("a canceled check read as reachable")
	}
	d.hooksForTest().dialStore = storeAnswers
	if !d.storeReachable(context.Background(), "store.example:5000", false) {
		t.Fatal("the canceled check was remembered as an unreachable store")
	}
}
