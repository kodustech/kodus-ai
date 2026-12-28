package tarball

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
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

func digestOf(body []byte) (string, int64) {
	sum := sha256.Sum256(body)
	return hex.EncodeToString(sum[:]), int64(len(body))
}

// hubOptions is a hub fetch of body with body's own digest.
func hubOptions(t *testing.T, body []byte) HubFetchOptions {
	t.Helper()
	sha, size := digestOf(body)
	return HubFetchOptions{Open: opener(body), SHA256: sha, Size: size, Dest: filepath.Join(t.TempDir(), "repo"), WorkDir: t.TempDir(), Extractor: InProcessExtractor{}, RetryBackoff: time.Millisecond}
}

func opener(body []byte) func(context.Context) (io.ReadCloser, error) {
	return func(context.Context) (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(body)), nil }
}

// A tarball from the hub is extracted like a forge's: the top directory
// dropped, the temp file gone afterwards.
func TestFetchExtractExtractsTheHubTarball(t *testing.T) {
	o := hubOptions(t, hubArchive(t))
	work, dest := o.WorkDir, o.Dest
	if _, err := FetchExtract(context.Background(), o); err != nil {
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
	o := hubOptions(t, body)
	o.MaxBytes = int64(len(body) - 1)
	dest := o.Dest
	_, err := FetchExtract(context.Background(), o)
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
	o := hubOptions(t, hubArchive(t))
	o.Open = func(context.Context) (io.ReadCloser, error) { return nil, refused }
	_, err := FetchExtract(context.Background(), o)
	if !errors.Is(err, refused) {
		t.Fatalf("err %v", err)
	}
}

// nothingExtracted fails when dest exists or a temp file is left in work.
func nothingExtracted(t *testing.T, o HubFetchOptions) {
	t.Helper()
	if _, err := os.Stat(o.Dest); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("something was extracted: %v", err)
	}
	if left, _ := os.ReadDir(o.WorkDir); len(left) != 0 {
		t.Fatalf("temp files left: %v", left)
	}
}

// A download whose bytes are not the staged tarball's (same size, another
// SHA-256; a shorter one; a longer one) extracts nothing. Before, the cell
// extracted whatever the hub streamed.
func TestFetchExtractRefusesADownloadThatDoesNotMatchItsDigest(t *testing.T) {
	body := hubArchive(t)
	other := bytes.Clone(body)
	other[len(other)-1] ^= 0xff
	for name, served := range map[string][]byte{"other bytes": other, "shorter": body[:len(body)-1], "longer": append(bytes.Clone(body), 0)} {
		o := hubOptions(t, body)
		o.Open = opener(served)
		_, err := FetchExtract(context.Background(), o)
		if !errors.Is(err, ErrDigestMismatch) || !strings.Contains(err.Error(), "the hub source does not match its digest") {
			t.Fatalf("%s: err %v", name, err)
		}
		nothingExtracted(t, o)
	}
}

// A hub fetch without a digest is refused before the hub is asked.
func TestFetchExtractRefusesAHubFetchWithoutADigest(t *testing.T) {
	for name, edit := range map[string]func(*HubFetchOptions){
		"no sha256": func(o *HubFetchOptions) { o.SHA256 = "" },
		"short sha": func(o *HubFetchOptions) { o.SHA256 = o.SHA256[:62] },
		"no size":   func(o *HubFetchOptions) { o.Size = 0 },
	} {
		o := hubOptions(t, hubArchive(t))
		edit(&o)
		var opened atomic.Int32
		o.Open = func(context.Context) (io.ReadCloser, error) { opened.Add(1); return nil, errors.New("opened") }
		if _, err := FetchExtract(context.Background(), o); err == nil || opened.Load() != 0 {
			t.Fatalf("%s: err %v, opens %d", name, err, opened.Load())
		}
	}
}

// cutReader serves part of a body, then fails like a hub that went away.
type cutReader struct {
	r   io.Reader
	err error
}

func (c *cutReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	if errors.Is(err, io.EOF) {
		return n, c.err
	}
	return n, err
}

var errTransient = errors.New("hub went away (close 1001)")

func retryTransient(err error) bool { return errors.Is(err, errTransient) }

// A download cut once (a hub deploy) is tried again and the second, whole
// download is extracted; the cut one leaves no temp file. Before, the first
// cut failed the claim.
func TestFetchExtractRetriesATransientFailureOnce(t *testing.T) {
	body := hubArchive(t)
	o := hubOptions(t, body)
	o.Retryable = retryTransient
	var opens atomic.Int32
	o.Open = func(context.Context) (io.ReadCloser, error) {
		if opens.Add(1) == 1 {
			return io.NopCloser(&cutReader{r: bytes.NewReader(body[:len(body)/2]), err: errTransient}), nil
		}
		return io.NopCloser(bytes.NewReader(body)), nil
	}
	if _, err := FetchExtract(context.Background(), o); err != nil {
		t.Fatal(err)
	}
	if opens.Load() != 2 {
		t.Fatalf("opens %d, want 2", opens.Load())
	}
	if b, err := os.ReadFile(filepath.Join(o.Dest, "README.md")); err != nil || string(b) != "shop" {
		t.Fatalf("README.md %q %v", b, err)
	}
	if left, _ := os.ReadDir(o.WorkDir); len(left) != 0 {
		t.Fatalf("temp files left: %v", left)
	}
}

// One retry only, and none for a failure Retryable refuses (a 4xx) or a
// digest mismatch.
func TestFetchExtractRetriesAtMostOnceAndNeverARefusal(t *testing.T) {
	refused := errors.New("hubsource: the hub refused the source (403)")
	body := hubArchive(t)
	other := bytes.Clone(body)
	other[0] ^= 0xff
	for name, tc := range map[string]struct {
		open  func() (io.ReadCloser, error)
		opens int32
	}{
		"transient twice": {func() (io.ReadCloser, error) { return nil, errTransient }, 2},
		"refused":         {func() (io.ReadCloser, error) { return nil, refused }, 1},
		"digest mismatch": {func() (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(other)), nil }, 1},
	} {
		o := hubOptions(t, body)
		o.Retryable = retryTransient
		var opens atomic.Int32
		o.Open = func(context.Context) (io.ReadCloser, error) { opens.Add(1); return tc.open() }
		if _, err := FetchExtract(context.Background(), o); err == nil {
			t.Fatalf("%s: no error", name)
		}
		if opens.Load() != tc.opens {
			t.Fatalf("%s: opens %d, want %d", name, opens.Load(), tc.opens)
		}
		nothingExtracted(t, o)
	}
}
