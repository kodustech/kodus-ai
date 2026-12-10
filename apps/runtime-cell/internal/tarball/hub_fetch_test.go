package tarball

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func hubArchive(t *testing.T) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	if err := tw.WriteHeader(&tar.Header{Name: "o-r-0123/README.md", Typeflag: tar.TypeReg, Mode: 0o644, Size: 4}); err != nil {
		t.Fatal(err)
	}
	_, _ = tw.Write([]byte("shop"))
	_ = tw.Close()
	_ = gz.Close()
	return buf.Bytes()
}

func opener(body []byte) func(context.Context) (io.ReadCloser, error) {
	return func(context.Context) (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(body)), nil }
}

// A tarball from the hub is extracted like a forge's: the top directory
// dropped, the temp file gone afterwards.
func TestFetchExtractExtractsTheHubTarball(t *testing.T) {
	work, dest := t.TempDir(), filepath.Join(t.TempDir(), "repo")
	if _, err := FetchExtract(context.Background(), HubFetchOptions{Open: opener(hubArchive(t)), Dest: dest, WorkDir: work, Extractor: InProcessExtractor{}}); err != nil {
		t.Fatal(err)
	}
	if b, err := os.ReadFile(filepath.Join(dest, "README.md")); err != nil || string(b) != "shop" {
		t.Fatalf("README.md %q %v", b, err)
	}
	if left, _ := os.ReadDir(work); len(left) != 0 {
		t.Fatalf("temp files left: %v", left)
	}
}

// A hub download past MaxBytes extracts nothing.
func TestFetchExtractRefusesADownloadPastTheCap(t *testing.T) {
	body := hubArchive(t)
	dest := filepath.Join(t.TempDir(), "repo")
	_, err := FetchExtract(context.Background(), HubFetchOptions{Open: opener(body), Dest: dest, WorkDir: t.TempDir(), MaxBytes: int64(len(body) - 1), Extractor: InProcessExtractor{}})
	if err == nil || !strings.Contains(err.Error(), "larger than") {
		t.Fatalf("err %v", err)
	}
	if _, err := os.Stat(dest); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("something was extracted: %v", err)
	}
}

// A refused open is the fetch's error.
func TestFetchExtractReturnsTheOpenError(t *testing.T) {
	refused := errors.New("hubsource: the hub refused the source (403)")
	_, err := FetchExtract(context.Background(), HubFetchOptions{
		Open: func(context.Context) (io.ReadCloser, error) { return nil, refused },
		Dest: t.TempDir(), WorkDir: t.TempDir(), Extractor: InProcessExtractor{},
	})
	if !errors.Is(err, refused) {
		t.Fatalf("err %v", err)
	}
}
