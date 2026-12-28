package dockergvisor

import (
	"strings"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/dockercli"
)

// On the containerd image store the daemon pulls by digest itself and skips the blobs its content
// store holds (docs/runtime/shared-image-store.md section 17.2). The cell reads the manifest first
// (checked against the hub's digest), hands the token to that one pull, checks the image the daemon
// holds is the digest, names it as the build's own tag and drops the store's name.

func (s *skipFixture) containerd() *skipFixture {
	s.docker.hostStore = dockercli.StoreContainerd
	return s
}

// layerDigest is the digest of the one gzip layer the store holds.
func (s *skipFixture) layerDigest(t *testing.T) string {
	t.Helper()
	s.f.reg.mu.Lock()
	defer s.f.reg.mu.Unlock()
	for k, b := range s.f.reg.blobs {
		if len(b) > 2 && b[0] == 0x1f && b[1] == 0x8b {
			_, d, _ := strings.Cut(k, "@")
			return d
		}
	}
	t.Fatal("the store holds no layer")
	return ""
}

func (s *skipFixture) builtTag() string {
	s.docker.mu.Lock()
	defer s.docker.mu.Unlock()
	for ref, ok := range s.docker.images {
		if ok && strings.HasPrefix(ref, "kodus-build/") {
			return ref
		}
	}
	return ""
}

// The goal on the containerd store: every layer the daemon holds crosses the network zero times, and
// the cell moves no blob at all (only the manifest, to check it). The layer is removed from the
// store, so the cell's own archive pull could not have worked; the pull is taken, nothing is built.
func TestANativePullMovesNoBlobForALayerTheDaemonHolds(t *testing.T) {
	s := newSkipFixture(t).containerd()
	s.layerDigest(t)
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
	if len(s.f.reg.blobGets) != 0 {
		t.Fatalf("the cell fetched blobs: %v", s.f.reg.blobGets)
	}
	if len(s.docker.nativePulls) != 1 {
		t.Fatalf("pulls %d", len(s.docker.nativePulls))
	}
	p := s.docker.nativePulls[0]
	if p.Token != prToken || !strings.HasSuffix(p.Ref, "@"+s.pushed.Images[0].Digest) || !strings.HasPrefix(p.Ref, p.Host+"/"+s.f.repo+"@") || p.Endpoint == "" || p.TempDir == "" {
		t.Fatalf("the pull as the daemon was asked: %+v", p)
	}
	if s.builtTag() == "" {
		t.Fatalf("the image is not under the build's own tag: %v", s.docker.images)
	}
	if s.docker.images[p.Ref] {
		t.Fatal("the store's name stayed on the host")
	}
	for _, want := range []string{`"msg":"build.pr_image.pulled"`, `"store":"containerd"`, `"path":"native"`, `"skippedLayers":1`, `"blobs":0`, `"bytes":0`, `"rejectedLayers":0`, `"skip":""`} {
		if !strings.Contains(logs, want) {
			t.Fatalf("the pulled line lacks %s: %s", want, logs)
		}
	}
	if strings.Contains(logs, `"skippedBytes":0`) || strings.Contains(logs, prToken) {
		t.Fatalf("skipped bytes missing, or the token is in the log: %s", logs)
	}
}

// A layer the daemon downloaded (its output says so) is fetched bytes, not skipped ones.
func TestANativePullCountsTheLayersTheDaemonDownloaded(t *testing.T) {
	s := newSkipFixture(t).containerd()
	d := strings.TrimPrefix(s.layerDigest(t), "sha256:")
	s.docker.nativeDownloaded = []string{d[:12]}
	phases, logs := s.boot(t)
	if len(s.docker.builds) != 0 || !phaseNamed(phases, PhasePullPRImage) {
		t.Fatalf("builds %d, phases %v, log %s", len(s.docker.builds), phases, logs)
	}
	for _, want := range []string{`"path":"native"`, `"skippedLayers":0`, `"skippedBytes":0`, `"blobs":1`} {
		if !strings.Contains(logs, want) {
			t.Fatalf("the pulled line lacks %s: %s", want, logs)
		}
	}
	if strings.Contains(logs, `"bytes":0,`) {
		t.Fatalf("fetched bytes are zero for a downloaded layer: %s", logs)
	}
}

// A daemon that cannot pull leaves the whole archive pull, which is taken; the store's name is not
// left behind by a pull that did not finish well.
func TestANativePullThatFailsFallsBackToTheArchivePull(t *testing.T) {
	s := newSkipFixture(t).containerd()
	s.docker.nativeWrongID = true
	phases, logs := s.boot(t)
	if len(s.docker.builds) != 0 || !phaseNamed(phases, PhasePullPRImage) || s.gzipBlobGets() != 1 {
		t.Fatalf("builds %d, phases %v, layer blobs %d, log %s", len(s.docker.builds), phases, s.gzipBlobGets(), logs)
	}
	if !strings.Contains(logs, `"skip":"native_id_mismatch"`) || !strings.Contains(logs, `"path":"archive"`) {
		t.Fatalf("log %s", logs)
	}
	if s.docker.images[s.docker.nativePulls[0].Ref] {
		t.Fatal("an image whose id is not the digest stayed under the store's name")
	}
}

// A store that serves other bytes than the hub's digest is refused before the daemon is asked
// (the manifest is checked first), and the claim builds with the code it always had.
func TestANativePullChecksTheManifestBeforeTheDaemonPulls(t *testing.T) {
	s := newSkipFixture(t).containerd()
	s.f.reg.tamper = true
	phases, _ := s.boot(t)
	if len(s.docker.builds) != 1 || !phaseNamed(phases, PhasePRImageSkipped+"digest_mismatch") || len(s.docker.nativePulls) != 0 {
		t.Fatalf("builds %d, pulls %d, phases %v", len(s.docker.builds), len(s.docker.nativePulls), phases)
	}
}

// An image the store does not have builds, as before: the native pull is never tried for it.
func TestANativePullOfAMissingImageBuilds(t *testing.T) {
	s := newSkipFixture(t).containerd()
	s.f.reg.mu.Lock()
	s.f.reg.manifests = map[string][]byte{}
	s.f.reg.mu.Unlock()
	phases, _ := s.boot(t)
	if len(s.docker.builds) != 1 || !phaseNamed(phases, PhasePRImageSkipped+"pull") || len(s.docker.nativePulls) != 0 {
		t.Fatalf("builds %d, pulls %d, phases %v", len(s.docker.builds), len(s.docker.nativePulls), phases)
	}
}

// The daemon reaches the store at the host of the grant's endpoint: https anywhere, plain http only on
// loopback (what dockerd accepts without an insecure-registry setting), nothing else.
func TestThePullHostComesFromTheGrantEndpoint(t *testing.T) {
	for in, want := range map[string]string{
		"https://store.example:5000":   "store.example:5000",
		"https://store.example":        "store.example",
		"http://127.0.0.1:5000":        "127.0.0.1:5000",
		"http://localhost:5000":        "localhost:5000",
		"http://store.example:5000":    "",
		"ftp://store.example":          "",
		"https://u:p@store.example":    "",
		"https://store.example/prefix": "",
		"not a url":                    "",
	} {
		if got := pullHostOf(in); got != want {
			t.Errorf("pullHostOf(%q) = %q, want %q", in, got, want)
		}
	}
}
