package remotecache

import (
	"context"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func layersOf(n int) []string {
	var out []string
	for i := range n {
		out = append(out, fmt.Sprintf("layer %d %s", i, strings.Repeat("x", 100*i+10)))
	}
	return out
}

func storeWith(t *testing.T, reg *fakeRegistry, c Config) *Registry {
	t.Helper()
	srv := httptest.NewServer(reg)
	t.Cleanup(srv.Close)
	c.URL = srv.URL + "/kodus-build-cache"
	r, err := New(c)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

// Blobs go up at the same time, up to the bound and never past it.
func TestBlobsGoUpConcurrentlyUpToTheBoundAndNeverMore(t *testing.T) {
	for _, bound := range []int{1, 3, 4} {
		reg := newFakeRegistry()
		reg.holdUploads = 40 * time.Millisecond
		st := storeWith(t, reg, Config{Concurrency: bound})
		src := filepath.Join(t.TempDir(), "gen")
		writeCache(t, src, layersOf(8)...)
		if _, err := st.Push(context.Background(), keyA, src); err != nil {
			t.Fatal(err)
		}
		if reg.maxInflight != bound {
			t.Fatalf("bound %d: %d uploads at once at most, want exactly %d", bound, reg.maxInflight, bound)
		}
	}
}

// With no Concurrency set, four blobs move at once.
func TestTheDefaultIsFourBlobsAtOnce(t *testing.T) {
	reg := newFakeRegistry()
	reg.holdUploads = 40 * time.Millisecond
	st := storeWith(t, reg, Config{})
	src := filepath.Join(t.TempDir(), "gen")
	writeCache(t, src, layersOf(10)...)
	if _, err := st.Push(context.Background(), keyA, src); err != nil {
		t.Fatal(err)
	}
	if reg.maxInflight != DefaultConcurrency || DefaultConcurrency != 4 {
		t.Fatalf("%d at once, want 4", reg.maxInflight)
	}
}

// The manifest is PUT after every blob it names, and only once.
func TestTheManifestIsPutOnlyAfterEveryBlob(t *testing.T) {
	reg := newFakeRegistry()
	reg.holdUploads = 20 * time.Millisecond
	st := storeWith(t, reg, Config{Concurrency: 4})
	src := filepath.Join(t.TempDir(), "gen")
	writeCache(t, src, layersOf(8)...)
	if _, err := st.Push(context.Background(), keyA, src); err != nil {
		t.Fatal(err)
	}
	// 8 layers + the cache's own manifest blob + the index config = 10 blobs, then the manifest.
	if len(reg.order) != 11 || reg.order[10] != "manifest" || strings.Contains(strings.Join(reg.order[:10], ","), "manifest") {
		t.Fatalf("order %v: the manifest must come last, after 10 blobs", reg.order)
	}
}

// One blob failing fails the push, stops the uploads that have not started, and leaves no manifest.
func TestOneBlobFailingFailsThePushAndLeavesNoManifest(t *testing.T) {
	reg := newFakeRegistry()
	layers := layersOf(12)
	var failed atomic.Bool
	reg.failPut = func(string) bool { return !failed.Swap(true) } // the first upload to close fails
	reg.holdUploads = 20 * time.Millisecond
	st := storeWith(t, reg, Config{Concurrency: 2})
	src := filepath.Join(t.TempDir(), "gen")
	writeCache(t, src, layers...)
	stats, err := st.Push(context.Background(), keyA, src)
	if err == nil || !strings.Contains(err.Error(), "500") {
		t.Fatalf("err = %v, want the 500 of the failed blob", err)
	}
	if len(reg.manifests) != 0 {
		t.Fatalf("%d manifests after a failed blob", len(reg.manifests))
	}
	if stats.Moved > 2 { // the other upload in flight at the bound of 2, nothing after
		t.Fatalf("%d blobs moved: the failure did not stop the rest", stats.Moved)
	}
}

// A cancelled context stops the push.
func TestACancelledContextStopsAConcurrentPush(t *testing.T) {
	reg := newFakeRegistry()
	reg.holdUploads = 50 * time.Millisecond
	st := storeWith(t, reg, Config{Concurrency: 4})
	src := filepath.Join(t.TempDir(), "gen")
	writeCache(t, src, layersOf(8)...)
	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(20*time.Millisecond, cancel)
	if _, err := st.Push(ctx, keyA, src); err == nil {
		t.Fatal("a cancelled push succeeded")
	}
	if len(reg.manifests) != 0 {
		t.Fatal("a cancelled push left a manifest")
	}
}

// Chunked uploads still go in pieces under the proxy's limit while blobs overlap.
func TestChunkedUploadsStillWorkUnderConcurrency(t *testing.T) {
	reg := newFakeRegistry()
	reg.maxBody = 2_000
	reg.holdUploads = 20 * time.Millisecond
	st := storeWith(t, reg, Config{Concurrency: 4, ChunkBytes: 1_500})
	src := filepath.Join(t.TempDir(), "gen")
	var layers []string
	for i := range 6 {
		layers = append(layers, strings.Repeat(string(rune('a'+i)), 4_000)) // 3 pieces each
	}
	writeCache(t, src, layers...)
	if _, err := st.Push(context.Background(), keyA, src); err != nil {
		t.Fatalf("chunked push under concurrency: %v", err)
	}
	if reg.patches != 18 || len(reg.partial) != 0 {
		t.Fatalf("%d PATCHes (want 18), %d uploads left open", reg.patches, len(reg.partial))
	}
	if reg.maxInflight < 2 {
		t.Fatalf("chunked blobs never overlapped (%d)", reg.maxInflight)
	}
	dst := filepath.Join(t.TempDir(), "pulled")
	if _, err := st.Pull(context.Background(), keyA, dst); err != nil {
		t.Fatal(err)
	}
}

// A pull fetches blobs at the same time, up to the bound, and the result is the cache that was pushed.
func TestAPullFetchesConcurrentlyAndComesBackByteIdentical(t *testing.T) {
	reg := newFakeRegistry()
	st := storeWith(t, reg, Config{Concurrency: 3})
	src := filepath.Join(t.TempDir(), "gen")
	writeCache(t, src, layersOf(9)...)
	if _, err := st.Push(context.Background(), keyA, src); err != nil {
		t.Fatal(err)
	}
	reg.getDelay = 40 * time.Millisecond
	dst := filepath.Join(t.TempDir(), "pulled")
	stats, err := st.Pull(context.Background(), keyA, dst)
	if err != nil {
		t.Fatal(err)
	}
	if reg.maxGets < 2 || reg.maxGets > 3 {
		t.Fatalf("%d blob GETs at once, want 2 or 3", reg.maxGets)
	}
	if stats.Blobs != 10 || stats.Moved != 10 {
		t.Fatalf("stats %+v, want 10 blobs", stats)
	}
	sameTree(t, src, dst)
}

// A pull with a blob that does not match fails whole and leaves nothing.
func TestAConcurrentPullWithOneBadBlobFailsAndLeavesNothing(t *testing.T) {
	reg := newFakeRegistry()
	st := storeWith(t, reg, Config{Concurrency: 4})
	src := filepath.Join(t.TempDir(), "gen")
	layers := layersOf(8)
	writeCache(t, src, layers...)
	if _, err := st.Push(context.Background(), keyA, src); err != nil {
		t.Fatal(err)
	}
	bad := sum([]byte(layers[5]))
	reg.tamper = func(d string, b []byte) []byte {
		if d == bad {
			return append([]byte("x"), b[1:]...)
		}
		return b
	}
	dst := filepath.Join(t.TempDir(), "pulled")
	if _, err := st.Pull(context.Background(), keyA, dst); err == nil {
		t.Fatal("a tampered blob was pulled")
	}
	if _, err := os.Stat(dst); err == nil {
		t.Fatal("a failed pull left a directory")
	}
}

// A baked image pushed and pulled through the concurrent path is the same bytes.
func TestABakedImageMovesConcurrentlyAndComesBackIdentical(t *testing.T) {
	reg := newFakeRegistry()
	reg.holdUploads = 20 * time.Millisecond
	st := storeWith(t, reg, Config{Concurrency: 4})
	src := t.TempDir()
	writeSaved(t, src, layersOf(8)...)
	digest, stats, err := st.PushImage(context.Background(), imageA, src)
	if err != nil {
		t.Fatal(err)
	}
	if stats.Blobs != 9 || reg.maxInflight < 2 || reg.maxInflight > 4 {
		t.Fatalf("stats %+v, %d at once", stats, reg.maxInflight)
	}
	if last := reg.order[len(reg.order)-1]; last != "manifest" {
		t.Fatalf("order %v: the manifest is not last", reg.order)
	}
	tarball := filepath.Join(t.TempDir(), "img.tar")
	if _, err := st.PullImage(context.Background(), imageA, digest, tarball, "kodus-bake/c/o/e:g-fp"); err != nil {
		t.Fatal(err)
	}
	for _, l := range layersOf(8) {
		if got := tarFile(t, tarball, blobPath(sum([]byte(l)))); got != l {
			t.Fatalf("a layer came back different")
		}
	}
}

func sameTree(t *testing.T, a, b string) {
	t.Helper()
	read := func(root string) map[string]string {
		out := map[string]string{}
		_ = filepath.Walk(root, func(p string, info os.FileInfo, err error) error {
			if err == nil && info.Mode().IsRegular() {
				rel, _ := filepath.Rel(root, p)
				if rel == "oci-layout" { // the pull writes it; the builder's export does not
					return nil
				}
				data, _ := os.ReadFile(p) //nolint:gosec // G122: a test fixture tree under t.TempDir(), no one else writes it
				out[rel] = string(data)
			}
			return nil
		})
		return out
	}
	ma, mb := read(a), read(b)
	if len(ma) != len(mb) {
		t.Fatalf("%d files vs %d", len(ma), len(mb))
	}
	for k, v := range ma {
		if mb[k] != v {
			t.Fatalf("%s differs", k)
		}
	}
}
