package remotecache

import (
	"context"
	"errors"
	"strings"
	"testing"
)

// ImageLayers reads only the manifest by the hub's digest, checked against it, and gives the layers
// (digest and size) a daemon's own pull will fetch or skip. No blob is read.
func TestImageLayersReadsTheManifestByItsDigestAndNoBlob(t *testing.T) {
	reg := newFakeRegistry()
	spy := &getSpy{inner: reg}
	store := newStore(t, spy)
	src := t.TempDir()
	gzd, _ := savedWithDiffIDs(t, src, "base layer", "pr layer")
	digest, _, err := store.PushImage(context.Background(), imageA, src)
	if err != nil {
		t.Fatal(err)
	}
	layers, err := store.ImageLayers(context.Background(), imageA, digest)
	if err != nil {
		t.Fatal(err)
	}
	if len(layers) != 2 || layers[0].Digest != gzd[0] || layers[1].Digest != gzd[1] || layers[0].Size != int64(len(gz(t, "base layer"))) {
		t.Fatalf("layers %+v, want %v", layers, gzd)
	}
	if len(spy.gets) != 0 {
		t.Fatalf("a blob was read: %v", spy.gets)
	}
}

func TestImageLayersRefusesAManifestThatIsNotTheDigestAndSaysNotFound(t *testing.T) {
	reg := newFakeRegistry()
	store := newStore(t, reg)
	src := t.TempDir()
	_, _ = savedWithDiffIDs(t, src, "base layer")
	digest, _, err := store.PushImage(context.Background(), imageA, src)
	if err != nil {
		t.Fatal(err)
	}
	reg.mu.Lock()
	for k, v := range reg.manifests {
		if strings.HasSuffix(k, ":"+digest) {
			reg.manifests[k] = []byte(strings.Replace(string(v), "amd64", "arm64", 1) + " ")
		}
	}
	reg.mu.Unlock()
	if _, err := store.ImageLayers(context.Background(), imageA, digest); !errors.Is(err, ErrDigestMismatch) {
		t.Fatalf("err = %v, want ErrDigestMismatch", err)
	}
	other := imageA
	other.Org = "org-b"
	if _, err := store.ImageLayers(context.Background(), other, digest); !errors.Is(err, ErrNotFound) {
		t.Fatalf("err = %v, want ErrNotFound", err)
	}
	if _, err := store.ImageLayers(context.Background(), imageA, "not-a-digest"); err == nil {
		t.Fatal("a ref that is not a digest was read")
	}
}
