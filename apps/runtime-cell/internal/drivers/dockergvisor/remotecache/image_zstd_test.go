package remotecache

import (
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

var zstdMagic = string([]byte{0x28, 0xb5, 0x2f, 0xfd})

// fakeZstd is a "zstd" stream that is the magic and the plain bytes: enough for the layer sniffing.
func fakeZstdDecoder(_ context.Context, src io.Reader, dst io.Writer) error {
	b, _ := io.ReadAll(src)
	_, err := dst.Write(bytes.TrimPrefix(b, []byte(zstdMagic)))
	return err
}

func assertConvertedAndScannable(t *testing.T, dir string, before savedImage, plain []string) {
	t.Helper()
	after := readManifestFile(t, dir)
	for i, want := range plain {
		if after.Layers[i] == before.Layers[i] {
			t.Fatalf("layer %d kept its zstd name", i)
		}
		if _, err := os.Stat(filepath.Join(dir, before.Layers[i])); !os.IsNotExist(err) {
			t.Fatalf("zstd layer %d is still on disk: %v", i, err)
		}
		b, err := os.ReadFile(filepath.Join(dir, after.Layers[i]))
		if err != nil {
			t.Fatal(err)
		}
		if b[0] != 0x1f || b[1] != 0x8b {
			t.Fatalf("layer %d is not gzip", i)
		}
		if after.Layers[i] != blobPath(sum(b)) {
			t.Fatalf("layer %d is not named by its digest", i)
		}
		zr, err := gzip.NewReader(bytes.NewReader(b))
		if err != nil {
			t.Fatal(err)
		}
		got, _ := io.ReadAll(zr)
		if string(got) != want {
			t.Fatalf("layer %d content differs", i)
		}
	}
	if after.Config != before.Config {
		t.Fatal("the config moved")
	}
	// The scan now reads every layer; a secret in the converted layer is still found.
	var seen strings.Builder
	err := CheckImageSecrets(dir, func(r io.Reader) (bool, error) {
		b, _ := io.ReadAll(r)
		seen.Write(b)
		return false, nil
	})
	if err != nil {
		t.Fatalf("scan after convert: %v", err)
	}
	for _, p := range plain {
		if !strings.Contains(seen.String(), p) {
			t.Fatal("the scan did not read a converted layer's plain bytes")
		}
	}
}

func TestZstdLayerIsRefusedBeforeConversionAndGzipAfter(t *testing.T) {
	dir := t.TempDir()
	plain := strings.Repeat("zstd layer ", 4000)
	writeSaved(t, dir, zstdMagic+plain, "a plain tar layer")
	before := readManifestFile(t, dir)
	if err := CheckImageSecrets(dir, func(io.Reader) (bool, error) { return false, nil }); !errors.Is(err, ErrUnscannedLayer) {
		t.Fatalf("before: %v", err)
	}
	st, err := ConvertZstdLayers(context.Background(), dir, 2, nil, fakeZstdDecoder)
	if err != nil {
		t.Fatal(err)
	}
	if st.Layers != 1 || st.RawBytes != int64(len(plain)) {
		t.Fatalf("stats %+v", st)
	}
	after := readManifestFile(t, dir)
	if after.Layers[1] != before.Layers[1] {
		t.Fatal("a plain layer was touched")
	}
	assertConvertedAndScannable(t, dir, before, []string{plain})
	if _, err := CompressImageLayers(context.Background(), dir, 2, nil); err != nil {
		t.Fatal(err)
	}
}

func TestZstdWithoutADecoderLeavesTheLayer(t *testing.T) {
	dir := t.TempDir()
	writeSaved(t, dir, zstdMagic+"x")
	before := readManifestFile(t, dir)
	if _, err := ConvertZstdLayers(context.Background(), dir, 1, nil, nil); !errors.Is(err, ErrNoZstd) {
		t.Fatalf("got %v", err)
	}
	if after := readManifestFile(t, dir); after.Layers[0] != before.Layers[0] {
		t.Fatal("the layer moved")
	}
	// No zstd layer, no decoder needed.
	dir2 := t.TempDir()
	writeSaved(t, dir2, "plain")
	if _, err := ConvertZstdLayers(context.Background(), dir2, 1, nil, nil); err != nil {
		t.Fatal(err)
	}
}

func TestZstdHostBinary(t *testing.T) {
	bin, err := exec.LookPath("zstd")
	if err != nil {
		t.Skip("no zstd binary")
	}
	plain := strings.Repeat("real zstd layer ", 6000)
	cmd := exec.Command(bin, "-c")
	cmd.Stdin = strings.NewReader(plain)
	z, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	writeSaved(t, dir, string(z))
	before := readManifestFile(t, dir)
	dec, err := HostZstdDecoder()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ConvertZstdLayers(context.Background(), dir, 1, nil, dec); err != nil {
		t.Fatal(err)
	}
	assertConvertedAndScannable(t, dir, before, []string{plain})
}
