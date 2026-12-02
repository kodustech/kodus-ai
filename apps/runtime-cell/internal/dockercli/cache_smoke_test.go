//go:build dockersmoke

package dockercli

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/buildprogress"
)

// The build cache path against real BuildKit and a real distribution registry, with the cell's own RunBuild and so its
// exact --import-cache and --export-cache specs (registryCacheSpec): build a 2-layer image twice, and the second
// build must report both layers CACHED from the registry, which must hold the cache manifest. A cache that never
// reached the registry (the export cut, as on 2026-12-02) fails here, where BuildKit alone says "done".
//
// Opt in, never part of `go test`:
//
//	KGR_CACHE_E2E=1 go test -tags dockersmoke -run TestSmokeRegistryBuildCache -v ./internal/dockercli/
//
// KGR_BUILDKIT_IMAGE (default moby/buildkit:rootless) and KGR_REGISTRY_IMAGE (default registry:2) pick the images;
// the runtime is runc (a laptop has no gVisor), which proves the specs and BuildKit's behavior, not the sandbox.
func TestSmokeRegistryBuildCache(t *testing.T) {
	if os.Getenv("KGR_CACHE_E2E") != "1" {
		t.Skip("KGR_CACHE_E2E=1 not set")
	}
	if _, err := exec.LookPath("docker"); err != nil {
		t.Skip("no docker")
	}
	envOr := func(k, def string) string {
		if v := os.Getenv(k); v != "" {
			return v
		}
		return def
	}
	buildkit, registry := envOr("KGR_BUILDKIT_IMAGE", "moby/buildkit:rootless"), envOr("KGR_REGISTRY_IMAGE", "registry:2")
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Minute)
	defer cancel()
	docker := func(args ...string) string {
		t.Helper()
		out, err := exec.CommandContext(ctx, "docker", args...).CombinedOutput()
		if err != nil {
			t.Fatalf("docker %s: %v\n%s", strings.Join(args, " "), err, out)
		}
		return strings.TrimSpace(string(out))
	}

	// A network of its own, with fixed addresses, as the cell's claim networks have.
	n := strconv.Itoa(int(time.Now().UnixNano()%200) + 20)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	netName, regName := "kgr-cache-"+suffix, "kgr-cache-reg-"+suffix
	subnet, regIP, builderIP := "10.241."+n+".0/24", "10.241."+n+".2", "10.241."+n+".3"
	docker("network", "create", "--subnet", subnet, netName)
	t.Cleanup(func() {
		_ = exec.Command("docker", "rm", "-f", "-v", regName).Run()
		_ = exec.Command("docker", "network", "rm", netName).Run()
	})
	docker("run", "-d", "--name", regName, "--network", netName, "--ip", regIP, registry)

	cli := CLI{}
	cacheRepoRef := regIP + ":5000/kodus-ci/o-test/e-test/cache:s-smoke"

	dir := t.TempDir()
	ctxDir := filepath.Join(dir, "ctx")
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.MkdirAll(ctxDir, 0o755))
	// Two layers, no base image to pull: the build needs no network but the registry's.
	must(os.WriteFile(filepath.Join(ctxDir, "Dockerfile"), []byte("FROM scratch\nCOPY a.txt /a.txt\nCOPY b.txt /b.txt\n"), 0o644))
	must(os.WriteFile(filepath.Join(ctxDir, "a.txt"), []byte(strings.Repeat("a", 300_000)), 0o644))
	must(os.WriteFile(filepath.Join(ctxDir, "b.txt"), []byte(strings.Repeat("b", 300_000)), 0o644))
	resolv := filepath.Join(dir, "resolv.conf")
	must(os.WriteFile(resolv, []byte("nameserver 127.0.0.1\n"), 0o644))
	dockerCfg := filepath.Join(dir, "dockercfg")
	must(os.MkdirAll(dockerCfg, 0o755))
	must(os.WriteFile(filepath.Join(dockerCfg, "config.json"), []byte(`{"auths":{}}`), 0o644))

	// Waits for the registry to answer.
	deadline := time.Now().Add(30 * time.Second)
	for {
		if _, err := CacheManifestDigest(ctx, nil, regIP+":5000/probe/x:t", true, ""); err == nil || errors.Is(err, ErrNoCacheManifest) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the registry never answered")
		}
		time.Sleep(500 * time.Millisecond)
	}

	build := func(name string) (*buildprogress.Tracker, string) {
		t.Helper()
		out := filepath.Join(dir, "out-"+name)
		must(os.MkdirAll(out, 0o777))
		must(os.Chmod(out, 0o777))
		tr := buildprogress.New()
		var mu sync.Mutex
		var log strings.Builder
		sink := func(line string) {
			tr.Line(line)
			mu.Lock()
			log.WriteString(line + "\n")
			mu.Unlock()
		}
		err := cli.RunBuild(WithOutput(ctx, sink), BuildRun{
			Image: buildkit, Runtime: "runc", Network: netName, Address: builderIP, Resolv: resolv,
			Context: ctxDir, Dockerfile: "Dockerfile", Tag: "kgr-cache-smoke:" + name, Out: out,
			RemoteCacheFrom: cacheRepoRef, RemoteCacheTo: cacheRepoRef, RemoteCacheInsecure: true, DockerConfig: dockerCfg,
			MemLimit: "2g",
		})
		mu.Lock()
		defer mu.Unlock()
		if err != nil {
			t.Fatalf("build %s: %v\n%s", name, err, log.String())
		}
		return tr, log.String()
	}

	// First build: the registry holds no cache. The import says so, the build goes on, the export lands.
	first, firstLog := build("first")
	t.Logf("first build output:\n%s", firstLog)
	if got := first.CacheImport(); got != buildprogress.ImportNotFound {
		t.Fatalf("first build import = %v, want not found", got)
	}
	if f, failed := first.Failure(); failed {
		t.Fatalf("the first build's import miss was taken for a failure: %+v", f)
	}
	if s := first.Summary(5); s.Cached != 0 {
		t.Fatalf("a build with no cache reported %d cached steps", s.Cached)
	}
	digest, err := CacheManifestDigest(ctx, nil, cacheRepoRef, true, "")
	if err != nil || !strings.HasPrefix(digest, "sha256:") {
		t.Fatalf("the registry holds no cache manifest after the export: %q %v\n%s", digest, err, firstLog)
	}

	// The layers went up compressed (force-compression=true, compression=zstd): raw tars of a big image are what a
	// registry's upload limit cut, so no manifest was ever written (2026-12-02).
	manifest := docker("exec", regName, "wget", "-qO-", "--header", "Accept: "+cacheManifestAccept,
		"http://localhost:5000/v2/kodus-ci/o-test/e-test/cache/manifests/s-smoke")
	if !strings.Contains(manifest, "+zstd") || strings.Contains(manifest, `layer.v1.tar"`) {
		t.Fatalf("the cache manifest does not carry zstd layers:\n%s", manifest)
	}

	// Second build, a builder with no state of its own: only the registry can make its steps CACHED.
	second, secondLog := build("second")
	t.Logf("second build output:\n%s", secondLog)
	if got := second.CacheImport(); got != buildprogress.ImportRead {
		t.Fatalf("second build import = %v, want read", got)
	}
	if s := second.Summary(5); s.Cached < 2 {
		t.Fatalf("second build: %d cached steps, want both COPY layers from the registry\n%s", s.Cached, secondLog)
	}
}
