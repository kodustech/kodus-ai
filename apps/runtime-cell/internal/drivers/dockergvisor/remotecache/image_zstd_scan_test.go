package remotecache

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// A zstd layer is scanned as it is, through a decoder, so it can be pushed as stored: its digest is
// the one the host's own daemon holds, which is what a daemon-made pull skips by. A secret in it is
// found; a clean one passes; with no decoder it is still refused as unscanned.
func TestAZstdLayerIsScannedThroughADecoderWithoutBeingRewritten(t *testing.T) {
	const secret = "db-password-0123"
	cases := map[string]struct {
		layer string
		dec   ZstdDecoder
		want  error
	}{
		"clean":      {zstdMagic + "clean layer", fakeZstdDecoder, nil},
		"secret":     {zstdMagic + "ENV=" + secret, fakeZstdDecoder, ErrSecretInImage},
		"no decoder": {zstdMagic + "clean layer", nil, ErrUnscannedLayer},
		"decoder dies": {zstdMagic + "clean layer", func(context.Context, io.Reader, io.Writer) error {
			return errors.New("zstd: corrupt")
		}, nil},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			writeSaved(t, dir, c.layer)
			before, _ := os.ReadFile(filepath.Join(dir, "manifest.json"))
			err := CheckImageSecretsWith(context.Background(), dir, carries(secret), c.dec)
			switch name {
			case "decoder dies":
				if err == nil || errors.Is(err, ErrSecretInImage) {
					t.Fatalf("a layer the decoder could not read passed: %v", err)
				}
			default:
				if c.want == nil && err != nil || c.want != nil && !errors.Is(err, c.want) {
					t.Fatalf("got %v, want %v", err, c.want)
				}
			}
			after, _ := os.ReadFile(filepath.Join(dir, "manifest.json"))
			if !bytes.Equal(before, after) {
				t.Fatal("the scan rewrote the image")
			}
		})
	}
}

// A zstd layer pushed as stored keeps its digest and goes up labelled zstd.
func TestAZstdLayerIsPushedUnderItsOwnDigest(t *testing.T) {
	reg := newFakeRegistry()
	store := newStore(t, reg)
	src := t.TempDir()
	layer := zstdMagic + "stored as the daemon holds it"
	writeSaved(t, src, layer)
	digest, _, err := store.PushImage(context.Background(), imageA, src)
	if err != nil {
		t.Fatal(err)
	}
	layers, err := store.ImageLayers(context.Background(), imageA, digest)
	if err != nil || len(layers) != 1 || layers[0].Digest != sum([]byte(layer)) {
		t.Fatalf("layers %+v err %v", layers, err)
	}
	reg.mu.Lock()
	defer reg.mu.Unlock()
	found := false
	for k, v := range reg.manifests {
		if strings.Contains(k, digest) && strings.Contains(string(v), layerZstd) {
			found = true
		}
	}
	if !found {
		t.Fatal("the manifest does not label the layer zstd")
	}
}
