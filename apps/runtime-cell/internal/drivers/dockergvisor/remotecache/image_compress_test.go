package remotecache

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func gz(t *testing.T, s string) []byte {
	t.Helper()
	var b bytes.Buffer
	w := gzip.NewWriter(&b)
	_, _ = w.Write([]byte(s))
	_ = w.Close()
	return b.Bytes()
}

// A plain-tar layer goes up as its gzip: a new blob named by the digest of the gzip bytes, the
// manifest's media type is the gzip one, the plain file is gone, the config is the same bytes (its
// diff ids stay the uncompressed digests), and a layer already gzip is left alone.
func TestPlainLayersAreGzippedAndTheConfigIsUntouched(t *testing.T) {
	dir := t.TempDir()
	plain1, plain2 := strings.Repeat("layer one ", 5000), strings.Repeat("layer two ", 7000)
	writeSaved(t, dir, plain1, plain2, string(gz(t, "already gzip")))
	before := readManifestFile(t, dir)
	cfgBefore, _ := os.ReadFile(filepath.Join(dir, before.Config))

	st, err := CompressImageLayers(context.Background(), dir, 2, nil)
	if err != nil {
		t.Fatal(err)
	}
	after := readManifestFile(t, dir)
	if st.Layers != 2 || st.RawBytes != int64(len(plain1)+len(plain2)) || st.GzBytes >= st.RawBytes/10 {
		t.Fatalf("stats %+v", st)
	}
	if after.Config != before.Config {
		t.Fatalf("config path moved: %s", after.Config)
	}
	if cfgAfter, _ := os.ReadFile(filepath.Join(dir, after.Config)); !bytes.Equal(cfgAfter, cfgBefore) {
		t.Fatal("the config changed")
	}
	if after.Layers[2] != before.Layers[2] {
		t.Fatal("a layer already gzip was rewritten")
	}
	for i, want := range []string{plain1, plain2} {
		if after.Layers[i] == before.Layers[i] {
			t.Fatalf("layer %d kept its plain name", i)
		}
		if _, err := os.Stat(filepath.Join(dir, before.Layers[i])); !os.IsNotExist(err) {
			t.Fatalf("plain layer %d is still on disk: %v", i, err)
		}
		b, err := os.ReadFile(filepath.Join(dir, after.Layers[i]))
		if err != nil {
			t.Fatal(err)
		}
		if got := blobPath(sum(b)); got != after.Layers[i] {
			t.Fatalf("layer %d is named %s, its bytes hash to %s", i, after.Layers[i], got)
		}
		zr, err := gzip.NewReader(bytes.NewReader(b))
		if err != nil {
			t.Fatal(err)
		}
		if plain, _ := io.ReadAll(zr); string(plain) != want {
			t.Fatalf("layer %d does not gunzip to the plain layer", i)
		}
	}
	// Nothing but blobs is left in blobs/sha256 (no temporary file).
	entries, _ := os.ReadDir(filepath.Join(dir, "blobs", "sha256"))
	if len(entries) != 4 {
		t.Fatalf("%d files in blobs/sha256, want config + 3 layers", len(entries))
	}
}

// What the registry stores names every compressed layer with the gzip media type and the gzip size.
func TestThePushedManifestNamesTheGzipLayers(t *testing.T) {
	reg := newFakeRegistry()
	store := newStore(t, reg)
	dir := t.TempDir()
	plain := strings.Repeat("a layer ", 9000)
	writeSaved(t, dir, plain)
	if _, err := CompressImageLayers(context.Background(), dir, 1, nil); err != nil {
		t.Fatal(err)
	}
	if _, st, err := store.PushImage(context.Background(), imageA, dir); err != nil || st.Bytes >= int64(len(plain)) {
		t.Fatalf("push: %v, %d bytes for a %d byte layer", err, st.Bytes, len(plain))
	}
	var m manifest
	for _, b := range reg.manifests {
		if err := json.Unmarshal(b, &m); err != nil {
			t.Fatal(err)
		}
	}
	if len(m.Layers) != 1 || m.Layers[0].MediaType != layerGzip || m.Layers[0].Size >= int64(len(plain)) {
		t.Fatalf("layers %+v", m.Layers)
	}
}

// Without the compression step the same image goes up as plain tar (the baseline the tests above beat).
func TestWithoutCompressionTheLayerStaysPlainTar(t *testing.T) {
	reg := newFakeRegistry()
	store := newStore(t, reg)
	dir := t.TempDir()
	writeSaved(t, dir, strings.Repeat("a layer ", 9000))
	if _, _, err := store.PushImage(context.Background(), imageA, dir); err != nil {
		t.Fatal(err)
	}
	var m manifest
	for _, b := range reg.manifests {
		_ = json.Unmarshal(b, &m)
	}
	if m.Layers[0].MediaType != layerTar {
		t.Fatalf("media type %s", m.Layers[0].MediaType)
	}
}

func TestACancelledContextStopsTheCompression(t *testing.T) {
	dir := t.TempDir()
	writeSaved(t, dir, strings.Repeat("a layer ", 9000))
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := CompressImageLayers(ctx, dir, 1, nil); err == nil {
		t.Fatal("a cancelled context compressed")
	}
}

func readManifestFile(t *testing.T, dir string) savedImage {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(dir, "manifest.json"))
	if err != nil {
		t.Fatal(err)
	}
	var s []savedImage
	if err := json.Unmarshal(b, &s); err != nil || len(s) != 1 {
		t.Fatalf("manifest.json: %v", err)
	}
	return s[0]
}

// Against the local Docker (REMOTECACHE_TEST_IMAGE=a local image): the image docker save wrote,
// compressed, pushed to the fake registry, pulled as writeLoadable lays it out, loads with docker
// load, keeps the layer digests of the original and runs.
func TestACompressedImageLoadsAndRunsInDocker(t *testing.T) {
	img := os.Getenv("REMOTECACHE_TEST_IMAGE")
	if img == "" {
		t.Skip("REMOTECACHE_TEST_IMAGE unset")
	}
	docker := func(args ...string) string {
		out, err := exec.Command("docker", args...).CombinedOutput()
		if err != nil {
			t.Fatalf("docker %v: %v: %s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	work := t.TempDir()
	saved := filepath.Join(work, "saved")
	docker("save", "-o", filepath.Join(work, "saved.tar"), img)
	if err := os.Mkdir(saved, 0o700); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("tar", "-xf", filepath.Join(work, "saved.tar"), "-C", saved).CombinedOutput(); err != nil {
		t.Fatalf("tar: %v %s", err, out)
	}
	plainify(t, saved)
	cs, err := CompressImageLayers(context.Background(), saved, 4, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("compressed %d layers: %d -> %d bytes", cs.Layers, cs.RawBytes, cs.GzBytes)
	if cs.Layers == 0 {
		t.Fatal("nothing was compressed")
	}
	store := newStore(t, newFakeRegistry())
	k := ImageKey{Org: "org-a", Env: "env-1", Fingerprint: "fp-real"}
	digest, _, err := store.PushImage(context.Background(), k, saved)
	if err != nil {
		t.Fatal(err)
	}
	tarball := filepath.Join(work, "pulled.tar")
	const tag = "kodus-bake-test/compressed:g1"
	if _, err := store.PullImage(context.Background(), k, digest, tarball, tag); err != nil {
		t.Fatal(err)
	}
	docker("load", "-q", "-i", tarball)
	t.Cleanup(func() { _ = exec.Command("docker", "rmi", "-f", tag).Run() })
	if got, want := docker("image", "inspect", "-f", "{{json .RootFS.Layers}}", tag), docker("image", "inspect", "-f", "{{json .RootFS.Layers}}", img); got != want {
		t.Fatalf("loaded layers %s, want %s", got, want)
	}
	t.Logf("run: %s", docker("run", "--rm", "--entrypoint", "/bin/sh", tag, "-c", "echo loaded-and-ran"))
}

// plainify turns the layers of a saved image into what the classic store writes: plain tars named by
// their own digest (the diff id), with manifest.json pointing at them. The containerd store saves
// them compressed, so a test against it would have nothing to compress.
func plainify(t *testing.T, dir string) {
	t.Helper()
	m := readManifestFile(t, dir)
	for i, l := range m.Layers {
		f, err := os.Open(filepath.Join(dir, l))
		if err != nil {
			t.Fatal(err)
		}
		zr, err := gzip.NewReader(f)
		if err != nil {
			_ = f.Close()
			continue // already plain
		}
		plain, err := io.ReadAll(zr)
		_ = f.Close()
		if err != nil {
			t.Fatal(err)
		}
		m.Layers[i] = blobPath(sum(plain))
		if err := os.WriteFile(filepath.Join(dir, m.Layers[i]), plain, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	raw, _ := os.ReadFile(filepath.Join(dir, "manifest.json"))
	var doc []map[string]any
	_ = json.Unmarshal(raw, &doc)
	doc[0]["Layers"] = m.Layers
	out, _ := json.Marshal(doc)
	if err := os.WriteFile(filepath.Join(dir, "manifest.json"), out, 0o600); err != nil {
		t.Fatal(err)
	}
}
