package remotecache

import (
	"archive/tar"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

// getSpy records every blob GET the registry served, by digest, so a test can prove a layer's bytes
// never crossed the network.
type getSpy struct {
	inner http.Handler
	mu    sync.Mutex
	gets  []string
}

func (s *getSpy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet {
		if _, d, ok := strings.Cut(r.URL.Path, "/blobs/"); ok {
			s.mu.Lock()
			s.gets = append(s.gets, d)
			s.mu.Unlock()
		}
	}
	s.inner.ServeHTTP(w, r)
}

func (s *getSpy) got(digest string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, g := range s.gets {
		if g == digest {
			return true
		}
	}
	return false
}

// savedWithDiffIDs writes an image `docker save` style at dir whose layers are the gzip of each plain
// layer (as the cell pushes them) and whose config names the real diff id of each. It returns the
// gzip digests (what the store serves) and the diff ids (what the host holds).
func savedWithDiffIDs(t *testing.T, dir string, plains ...string) (gzDigests, diffIDs []string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(dir, "blobs", "sha256"), 0o700); err != nil {
		t.Fatal(err)
	}
	put := func(b []byte) string {
		d := sum(b)
		if err := os.WriteFile(filepath.Join(dir, blobPath(d)), b, 0o600); err != nil {
			t.Fatal(err)
		}
		return d
	}
	var paths []string
	for _, p := range plains {
		d := put(gz(t, p))
		gzDigests = append(gzDigests, d)
		diffIDs = append(diffIDs, sum([]byte(p)))
		paths = append(paths, blobPath(d))
	}
	cfg, _ := json.Marshal(map[string]any{"architecture": "amd64", "os": "linux", "rootfs": map[string]any{"type": "layers", "diff_ids": diffIDs}})
	c := put(cfg)
	m, _ := json.Marshal([]map[string]any{{"Config": blobPath(c), "RepoTags": []string{"kodus-pr/x:g1"}, "Layers": paths}})
	if err := os.WriteFile(filepath.Join(dir, "manifest.json"), m, 0o600); err != nil {
		t.Fatal(err)
	}
	return gzDigests, diffIDs
}

// hostSource is a HostLayerSource that writes the given plain layers (by diff id) into dir.
func hostSource(plain map[string]string, calls *[][]string) HostLayerSource {
	return func(_ context.Context, want []string, dir string) (map[string]string, error) {
		if calls != nil {
			*calls = append(*calls, want)
		}
		out := map[string]string{}
		for _, id := range want {
			p, ok := plain[id]
			if !ok {
				continue
			}
			path := filepath.Join(dir, "blobs", "sha256", strings.TrimPrefix(id, "sha256:"))
			if err := os.WriteFile(path, []byte(p), 0o600); err != nil {
				return nil, err
			}
			out[id] = path
		}
		return out, nil
	}
}

func tarNames(t *testing.T, tarball string) map[string]string {
	t.Helper()
	f, err := os.Open(tarball)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = f.Close() }()
	tr := tar.NewReader(f)
	out := map[string]string{}
	for {
		h, err := tr.Next()
		if err != nil {
			return out
		}
		b, _ := io.ReadAll(tr)
		out[h.Name] = string(b)
	}
}

// The layers the host holds are never fetched: their bytes come from the host, the store is asked
// for the config and the layers the host lacks only, and the archive docker load takes names the
// host's plain layer for the skipped ones.
func TestAPullFetchesZeroBytesForTheLayersTheHostHolds(t *testing.T) {
	reg := newFakeRegistry()
	spy := &getSpy{inner: reg}
	store := newStore(t, spy)
	src := t.TempDir()
	gzd, ids := savedWithDiffIDs(t, src, "base layer one", "base layer two", "pr layer")
	digest, _, err := store.PushImage(context.Background(), imageA, src)
	if err != nil {
		t.Fatal(err)
	}
	host := map[string]struct{}{ids[0]: {}, ids[1]: {}}
	var calls [][]string
	tarball := filepath.Join(t.TempDir(), "i.tar")
	st, err := store.PullImage(context.Background(), imageA, digest, tarball, "kodus-build/m-api:c1",
		WithHostLayers(host), WithHostLayerSource(hostSource(map[string]string{ids[0]: "base layer one", ids[1]: "base layer two"}, &calls)))
	if err != nil {
		t.Fatal(err)
	}
	if spy.got(gzd[0]) || spy.got(gzd[1]) {
		t.Fatalf("a host-held layer crossed the network: %v", spy.gets)
	}
	if !spy.got(gzd[2]) {
		t.Fatal("the layer the host lacks was not fetched")
	}
	if len(calls) != 1 || len(calls[0]) != 2 {
		t.Fatalf("the source was asked for %v, want the two held layers once", calls)
	}
	wantSkipped := int64(len(gz(t, "base layer one")) + len(gz(t, "base layer two")))
	if st.Skipped != 2 || st.SkippedBytes != wantSkipped || st.Rejected != 0 || st.HostBytes != wantSkipped {
		t.Fatalf("stats %+v, want 2 skipped / %d bytes", st, wantSkipped)
	}
	// Only the config and the PR's layer were fetched: the whole pull moves exactly the skipped bytes more.
	full, err := store.PullImage(context.Background(), imageA, digest, filepath.Join(t.TempDir(), "full.tar"), "kodus-build/m-api:c2")
	if err != nil {
		t.Fatal(err)
	}
	if st.Blobs != 2 || full.Blobs != 4 || full.Bytes-st.Bytes != wantSkipped {
		t.Fatalf("skipping pull %+v, whole pull %+v: the difference must be the skipped layers' bytes (%d)", st, full, wantSkipped)
	}
	files := tarNames(t, tarball)
	var m []struct{ Layers []string }
	if err := json.Unmarshal([]byte(files["manifest.json"]), &m); err != nil || len(m) != 1 || len(m[0].Layers) != 3 {
		t.Fatalf("manifest.json %q: %v", files["manifest.json"], err)
	}
	for i, plain := range []string{"base layer one", "base layer two"} {
		if files[m[0].Layers[i]] != plain {
			t.Fatalf("layer %d = %q, want the host's plain layer", i, files[m[0].Layers[i]])
		}
	}
	if _, ok := files["index.json"]; ok {
		t.Fatal("a mixed archive carries an OCI index whose manifest names blobs it does not hold")
	}
}

// A layer the source hands over whose bytes are not the config's diff id is not trusted: it is
// fetched from the store, counted as rejected, and the image is still the digest's.
func TestAHostLayerThatIsNotItsDiffIDIsFetchedFromTheStore(t *testing.T) {
	reg := newFakeRegistry()
	spy := &getSpy{inner: reg}
	store := newStore(t, spy)
	src := t.TempDir()
	gzd, ids := savedWithDiffIDs(t, src, "base layer one", "pr layer")
	digest, _, err := store.PushImage(context.Background(), imageA, src)
	if err != nil {
		t.Fatal(err)
	}
	tarball := filepath.Join(t.TempDir(), "i.tar")
	st, err := store.PullImage(context.Background(), imageA, digest, tarball, "kodus-build/m-api:c1",
		WithHostLayers(map[string]struct{}{ids[0]: {}}), WithHostLayerSource(hostSource(map[string]string{ids[0]: "someone else's bytes"}, nil)))
	if err != nil {
		t.Fatal(err)
	}
	if !spy.got(gzd[0]) || st.Skipped != 0 || st.Rejected != 1 {
		t.Fatalf("stats %+v, gets %v: a layer that is not its diff id must come from the store", st, spy.gets)
	}
	if got := tarFile(t, tarball, blobPath(gzd[0])); got != string(gz(t, "base layer one")) {
		t.Fatal("the archive does not carry the store's layer")
	}
}

// A source that fails or hands over a file that is not there leaves the pull as it was: every layer
// from the store, nothing skipped.
func TestAHostSourceThatFailsLeavesTheFullPull(t *testing.T) {
	cases := map[string]HostLayerSource{
		"error": func(context.Context, []string, string) (map[string]string, error) {
			return nil, errors.New("docker save died")
		},
		"missing file": func(_ context.Context, want []string, dir string) (map[string]string, error) {
			return map[string]string{want[0]: filepath.Join(dir, "blobs", "sha256", "gone")}, nil
		},
		"outside the pull's directory": func(_ context.Context, want []string, _ string) (map[string]string, error) {
			p := filepath.Join(t.TempDir(), "elsewhere")
			_ = os.WriteFile(p, []byte("base layer one"), 0o600)
			return map[string]string{want[0]: p}, nil
		},
	}
	for name, source := range cases {
		t.Run(name, func(t *testing.T) {
			store := newStore(t, newFakeRegistry())
			src := t.TempDir()
			_, ids := savedWithDiffIDs(t, src, "base layer one", "pr layer")
			digest, _, err := store.PushImage(context.Background(), imageA, src)
			if err != nil {
				t.Fatal(err)
			}
			st, err := store.PullImage(context.Background(), imageA, digest, filepath.Join(t.TempDir(), "i.tar"), "kodus-build/m-api:c1",
				WithHostLayers(map[string]struct{}{ids[0]: {}}), WithHostLayerSource(source))
			if err != nil || st.Skipped != 0 || st.Blobs != 3 {
				t.Fatalf("stats %+v err %v: want the whole image from the store", st, err)
			}
		})
	}
}

// With a source, a layer the store does not have, or serves with other bytes than its digest, still
// fails the pull (the caller builds); the skip never hides it.
func TestAMissingOrTamperedStoreLayerStillFailsAPullThatSkips(t *testing.T) {
	setup := func(t *testing.T) (*fakeRegistry, *Registry, string, []string, []string) {
		reg := newFakeRegistry()
		store := newStore(t, reg)
		src := t.TempDir()
		gzd, ids := savedWithDiffIDs(t, src, "base layer one", "pr layer")
		digest, _, err := store.PushImage(context.Background(), imageA, src)
		if err != nil {
			t.Fatal(err)
		}
		return reg, store, digest, gzd, ids
	}
	pull := func(t *testing.T, store *Registry, digest string, ids []string) error {
		_, err := store.PullImage(context.Background(), imageA, digest, filepath.Join(t.TempDir(), "i.tar"), "kodus-build/m-api:c1",
			WithHostLayers(map[string]struct{}{ids[0]: {}}), WithHostLayerSource(hostSource(map[string]string{ids[0]: "base layer one"}, nil)))
		return err
	}
	t.Run("missing", func(t *testing.T) {
		reg, store, digest, gzd, ids := setup(t)
		reg.mu.Lock()
		for k := range reg.blobs {
			if strings.HasSuffix(k, "@"+gzd[1]) {
				delete(reg.blobs, k)
			}
		}
		reg.mu.Unlock()
		if err := pull(t, store, digest, ids); err == nil {
			t.Fatal("a pull with a layer missing from the store succeeded")
		}
	})
	t.Run("tampered", func(t *testing.T) {
		reg, store, digest, gzd, ids := setup(t)
		reg.tamper = func(d string, b []byte) []byte {
			if d == gzd[1] {
				return append([]byte("x"), b[1:]...)
			}
			return b
		}
		if err := pull(t, store, digest, ids); err == nil {
			t.Fatal("a pull with a tampered store layer succeeded")
		}
	})
}

// The source is not asked when there is nothing to ask for: no held layer among the config's.
func TestTheHostSourceIsNotAskedWithoutAHeldLayer(t *testing.T) {
	store := newStore(t, newFakeRegistry())
	src := t.TempDir()
	_, _ = savedWithDiffIDs(t, src, "base layer one", "pr layer")
	digest, _, err := store.PushImage(context.Background(), imageA, src)
	if err != nil {
		t.Fatal(err)
	}
	var calls [][]string
	st, err := store.PullImage(context.Background(), imageA, digest, filepath.Join(t.TempDir(), "i.tar"), "kodus-build/m-api:c1",
		WithHostLayers(map[string]struct{}{"sha256:" + strings.Repeat("e", 64): {}}), WithHostLayerSource(hostSource(nil, &calls)))
	if err != nil || len(calls) != 0 || st.Skipped != 0 {
		t.Fatalf("calls %v stats %+v err %v", calls, st, err)
	}
}
