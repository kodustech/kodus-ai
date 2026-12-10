package tarball

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/sourcecache"
)

// With a host cache, the second claim of one commit extracts it without
// opening the hub, for a gzip tarball and for a zip (Azure Repos) alike, and
// leaves nothing in the claim's work directory.
func TestFetchExtractWithACacheOpensTheHubOncePerDigest(t *testing.T) {
	for name, body := range map[string][]byte{
		"gzip": hubArchive(t),
		"zip":  zipArchive(t, zentry{name: "README.md", body: "shop"}),
	} {
		t.Run(name, func(t *testing.T) {
			cache, err := sourcecache.Open(sourcecache.Options{Dir: filepath.Join(t.TempDir(), "cache"), MaxBytes: 1 << 20})
			if err != nil {
				t.Fatal(err)
			}
			var opens atomic.Int32
			for range 2 {
				o := hubOptions(t, body)
				o.Open = func(context.Context) (io.ReadCloser, error) {
					opens.Add(1)
					return io.NopCloser(bytes.NewReader(body)), nil
				}
				o.Cache, o.Log = cache, slog.New(slog.DiscardHandler)
				if _, err := FetchExtract(context.Background(), o); err != nil {
					t.Fatal(err)
				}
				if got := readFile(t, filepath.Join(o.Dest, "README.md")); got != "shop" {
					t.Fatalf("README.md %q", got)
				}
				if left, _ := os.ReadDir(o.WorkDir); len(left) != 0 {
					t.Fatalf("files left in the work dir: %v", left)
				}
			}
			if n := opens.Load(); n != 1 {
				t.Fatalf("hub opened %d times, want 1", n)
			}
		})
	}
}

// A download that does not match its digest is never kept: the next claim
// downloads again and gets the archive the digest names.
func TestFetchExtractWithACacheNeverKeepsAMismatch(t *testing.T) {
	cache, err := sourcecache.Open(sourcecache.Options{Dir: filepath.Join(t.TempDir(), "cache"), MaxBytes: 1 << 20})
	if err != nil {
		t.Fatal(err)
	}
	body := hubArchive(t)
	bad := hubOptions(t, body)
	bad.Open = opener(make([]byte, len(body)))
	bad.Cache = cache
	if _, err := FetchExtract(context.Background(), bad); err == nil {
		t.Fatal("a mismatched download was extracted")
	}
	good := hubOptions(t, body)
	good.Cache = cache
	if _, err := FetchExtract(context.Background(), good); err != nil {
		t.Fatal(err)
	}
}
