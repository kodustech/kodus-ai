package dockergvisor

import (
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/compose/sandbox"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/dockercli"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
)

// A PR image pull takes the layers the host already holds from the host, not the store
// (docs/runtime/shared-image-store.md section 17).

// skipFixture is a PR side that pushed its image and a shard whose Docker already holds the layer the
// image is made of (the base image the host loaded from the environment template).
type skipFixture struct {
	f      *prFixture
	pushed driver.PRPush
	shard  *Driver
	docker *memDocker
	layer  string // the plain layer both hold
	dir    string
}

func newSkipFixture(t *testing.T) *skipFixture {
	t.Helper()
	f := newPRFixture(t)
	dir := project(t)
	pr, dockerPR := cell(t, "cell-pr", nil, nil)
	pushed := builderPush(t, pr, f.creds(true, time.Now().Add(time.Hour)), dir)
	var layer string
	for _, l := range dockerPR.layers {
		layer = l
	}
	if layer == "" {
		t.Fatal("the PR side built no layer")
	}
	shard, docker := cell(t, "cell-shard", nil, nil)
	docker.images["base:template"] = true
	docker.layer("base:template", layer)
	return &skipFixture{f: f, pushed: pushed, shard: shard, docker: docker, layer: layer, dir: dir}
}

func (s *skipFixture) boot(t *testing.T) ([]driver.BootPhase, string) {
	t.Helper()
	return shardBootSteps(t, s.shard, s.f.creds(false, time.Now().Add(time.Hour)), asShared(s.pushed), sandbox.Build{Service: "api", Context: s.dir, Dockerfile: "Dockerfile"})
}

// gzipBlobGets is how many layer blobs (gzip) the registry served: the config is JSON, so it is not counted.
func (s *skipFixture) gzipBlobGets() int {
	s.f.reg.mu.Lock()
	defer s.f.reg.mu.Unlock()
	n := 0
	for _, d := range s.f.reg.blobGets {
		for k, b := range s.f.reg.blobs {
			if strings.HasSuffix(k, "@"+d) && len(b) > 2 && b[0] == 0x1f && b[1] == 0x8b {
				n++
			}
		}
	}
	return n
}

// The goal: a layer the host holds crosses the network zero times. The store's copy of the layer is
// removed, so a pull that asked for it would fail; the pull is taken, nothing is built, the log says
// what was skipped, and the image the host loaded carries the host's layer.
func TestAPullMovesNoBytesForALayerTheHostHolds(t *testing.T) {
	s := newSkipFixture(t)
	s.f.reg.mu.Lock()
	for k, b := range s.f.reg.blobs {
		if len(b) > 2 && b[0] == 0x1f && b[1] == 0x8b {
			delete(s.f.reg.blobs, k)
		}
	}
	s.f.reg.mu.Unlock()
	phases, logs := s.boot(t)
	if len(s.docker.builds) != 0 || !phaseNamed(phases, PhasePullPRImage) {
		t.Fatalf("builds %d, phases %v, log %s", len(s.docker.builds), phases, logs)
	}
	if n := s.gzipBlobGets(); n != 0 {
		t.Fatalf("%d layer blobs crossed the network", n)
	}
	for _, want := range []string{`"msg":"build.pr_image.pulled"`, `"store":"classic"`, `"skippedLayers":1`, `"rejectedLayers":0`, `"blobs":1`} {
		if !strings.Contains(logs, want) {
			t.Fatalf("the pulled line lacks %s: %s", want, logs)
		}
	}
	if strings.Contains(logs, `"skippedBytes":0`) {
		t.Fatalf("skipped bytes not reported: %s", logs)
	}
	if s.docker.extracted != 1 {
		t.Fatalf("extracted %d layers", s.docker.extracted)
	}
	loaded := ""
	for tag, l := range s.docker.layers {
		if strings.HasPrefix(tag, "kodus-build/") {
			loaded = l
		}
	}
	if loaded != s.layer {
		t.Fatalf("the loaded image's layer is %q, want the host's %q", loaded, s.layer)
	}
}

// A host on the containerd image store never takes the classic path (plain layers from the host):
// its native pull is tried (prstore_native_test.go), and when that fails the whole archive pull runs,
// taken as before, with the log saying why nothing was skipped.
func TestAPullOnTheContainerdStoreWhoseNativePullFailsIsTheWholeOneAndSaysWhy(t *testing.T) {
	s := newSkipFixture(t)
	s.docker.hostStore = dockercli.StoreContainerd
	s.docker.nativeErr = errors.New("dockerd cannot reach the store")
	phases, logs := s.boot(t)
	if len(s.docker.builds) != 0 || !phaseNamed(phases, PhasePullPRImage) {
		t.Fatalf("builds %d, phases %v, log %s", len(s.docker.builds), phases, logs)
	}
	if s.docker.extractCalls != 0 || s.gzipBlobGets() != 1 {
		t.Fatalf("extract calls %d, layer blobs fetched %d", s.docker.extractCalls, s.gzipBlobGets())
	}
	for _, want := range []string{`"store":"containerd"`, `"skippedLayers":0`, `"skip":"native_failed"`, `"path":"archive"`, `"hostLayers":1`} {
		if !strings.Contains(logs, want) {
			t.Fatalf("the pulled line lacks %s: %s", want, logs)
		}
	}
}

// A daemon whose store cannot be read is treated as not classic: refused safely, pull taken whole.
func TestAPullWhoseStoreCannotBeReadSkipsNothing(t *testing.T) {
	s := newSkipFixture(t)
	s.docker.hostStoreErr = errors.New("docker info wedged")
	phases, logs := s.boot(t)
	if len(s.docker.builds) != 0 || !phaseNamed(phases, PhasePullPRImage) || s.docker.extractCalls != 0 || s.gzipBlobGets() != 1 {
		t.Fatalf("builds %d, phases %v, extract %d, log %s", len(s.docker.builds), phases, s.docker.extractCalls, logs)
	}
	if !strings.Contains(logs, `"skip":"store_unknown"`) {
		t.Fatalf("log %s", logs)
	}
}

// A host layer that cannot be extracted, or that is not the layer its diff id says, is never loaded:
// the layer comes from the store and the pull is still the digest's.
func TestAHostLayerThatFailsOrLiesIsTakenFromTheStore(t *testing.T) {
	for name, tc := range map[string]struct {
		set      func(*memDocker)
		rejected string
	}{
		"extract error": {func(m *memDocker) { m.extractErr = errors.New("docker save died") }, `"rejectedLayers":0`},
		"wrong bytes":   {func(m *memDocker) { m.extractLie = true }, `"rejectedLayers":1`},
	} {
		t.Run(name, func(t *testing.T) {
			s := newSkipFixture(t)
			tc.set(s.docker)
			phases, logs := s.boot(t)
			if len(s.docker.builds) != 0 || !phaseNamed(phases, PhasePullPRImage) || s.gzipBlobGets() != 1 {
				t.Fatalf("builds %d, phases %v, layer blobs fetched %d, log %s", len(s.docker.builds), phases, s.gzipBlobGets(), logs)
			}
			if !strings.Contains(logs, `"skippedLayers":0`) || !strings.Contains(logs, tc.rejected) {
				t.Fatalf("log %s", logs)
			}
			for tag, l := range s.docker.layers {
				if strings.HasPrefix(tag, "kodus-build/") && l != s.layer {
					t.Fatalf("the loaded layer is %q", l)
				}
			}
		})
	}
}

// Skipping never hides a store that serves other bytes than the hub's digest, or one whose image is
// gone: both build, with the codes they always had.
func TestASkippingPullStillBuildsOnADigestMismatchOrAMissingBlob(t *testing.T) {
	t.Run("digest mismatch", func(t *testing.T) {
		s := newSkipFixture(t)
		s.f.reg.tamper = true
		phases, _ := s.boot(t)
		if len(s.docker.builds) != 1 || !phaseNamed(phases, PhasePRImageSkipped+"digest_mismatch") {
			t.Fatalf("builds %d, phases %v", len(s.docker.builds), phases)
		}
	})
	t.Run("missing config", func(t *testing.T) {
		s := newSkipFixture(t)
		s.f.reg.mu.Lock()
		for k, b := range s.f.reg.blobs {
			if len(b) > 0 && b[0] == '{' {
				delete(s.f.reg.blobs, k)
			}
		}
		s.f.reg.mu.Unlock()
		phases, _ := s.boot(t)
		if len(s.docker.builds) != 1 || !phaseNamed(phases, PhasePRImageSkipped+"pull") {
			t.Fatalf("builds %d, phases %v", len(s.docker.builds), phases)
		}
	})
}
