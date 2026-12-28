package dockergvisor

import (
	"bytes"
	"context"
	"io"
	"strings"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/dockercli"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/drivers/dockergvisor/remotecache"
)

// What the PR side pushes must be what a daemon on the containerd store already holds, or the
// daemon's own pull (prstore_native_test.go) has nothing to skip. docker save on that store writes
// each layer as stored, so a zstd layer is pushed as it is, scanned through a decoder, and not
// rewritten as gzip; the classic store keeps converting it (its load takes gzip or plain only).

var zstdLayerMagic = string([]byte{0x28, 0xb5, 0x2f, 0xfd})

func useFakeZstd(t *testing.T) {
	t.Helper()
	old := zstdDecoder
	zstdDecoder = func() (remotecache.ZstdDecoder, error) {
		return func(_ context.Context, src io.Reader, dst io.Writer) error {
			b, err := io.ReadAll(src)
			if err != nil {
				return err
			}
			_, err = dst.Write(bytes.TrimPrefix(b, []byte(zstdLayerMagic)))
			return err
		}, nil
	}
	t.Cleanup(func() { zstdDecoder = old })
}

func (f *prFixture) holdsBlob(digest string) bool {
	f.reg.mu.Lock()
	defer f.reg.mu.Unlock()
	for k := range f.reg.blobs {
		if strings.HasSuffix(k, "@"+digest) {
			return true
		}
	}
	return false
}

func pushZstdOn(t *testing.T, store dockercli.StoreKind) (f *prFixture, layer string) {
	t.Helper()
	useFakeZstd(t)
	f = newPRFixture(t)
	pr, docker := cell(t, "cell-pr", nil, nil)
	docker.hostStore = store
	docker.layerPrefix = zstdLayerMagic
	pushed := builderPush(t, pr, f.creds(true, time.Now().Add(time.Hour)), project(t))
	if !pushed.OK {
		t.Fatalf("push %+v", pushed)
	}
	for _, l := range docker.layers {
		layer = l
	}
	return f, layer
}

func TestAZstdLayerIsPushedAsStoredOnTheContainerdStore(t *testing.T) {
	f, layer := pushZstdOn(t, dockercli.StoreContainerd)
	if !strings.HasPrefix(layer, zstdLayerMagic) || !f.holdsBlob(digestOfBytes([]byte(layer))) {
		t.Fatalf("the store does not hold the zstd layer under the daemon's digest")
	}
}

func TestAZstdLayerIsStillConvertedToGzipOnTheClassicStore(t *testing.T) {
	f, layer := pushZstdOn(t, dockercli.StoreClassic)
	if f.holdsBlob(digestOfBytes([]byte(layer))) {
		t.Fatal("a zstd layer was pushed as it is from a classic-store host")
	}
}
