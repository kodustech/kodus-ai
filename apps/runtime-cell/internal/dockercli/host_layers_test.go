package dockercli

import (
	"archive/tar"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func hexOf(s string) string {
	h := sha256.Sum256([]byte(s))
	return hex.EncodeToString(h[:])
}

// ImageStoreKind tells the containerd image store from the classic one by what `docker info` says;
// anything it cannot tell is an error, never a guess.
func TestImageStoreKindReadsDockerInfo(t *testing.T) {
	cases := map[string]struct {
		out  string
		want StoreKind
		fail bool
	}{
		"containerd": {`overlayfs|[["driver-type","io.containerd.snapshotter.v1"]]`, StoreContainerd, false},
		"classic":    {`overlay2|[["Backing Filesystem","extfs"],["Supports d_type","true"]]`, StoreClassic, false},
		"empty":      {``, "", true},
		"no driver":  {`|null`, "", true},
		"garbage":    {`not a daemon answer`, "", true},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			var args []string
			cli := CLI{Run: func(_ context.Context, _ []byte, _ string, a ...string) ([]byte, error) {
				args = a
				return []byte(c.out + "\n"), nil
			}}
			got, err := cli.ImageStoreKind(context.Background())
			if (err != nil) != c.fail || got != c.want {
				t.Fatalf("got %q, %v", got, err)
			}
			if args[0] != "info" {
				t.Fatalf("argv %v", args)
			}
		})
	}
	if _, err := (CLI{Run: func(context.Context, []byte, string, ...string) ([]byte, error) { return nil, errors.New("boom") }}).ImageStoreKind(context.Background()); err == nil {
		t.Fatal("a daemon error was swallowed")
	}
}

// HostLayerImages maps each layer diff id to an image that holds it, read without pulling.
func TestHostLayerImagesNamesAnImageForEveryDiffID(t *testing.T) {
	cli := CLI{Run: func(_ context.Context, _ []byte, _ string, a ...string) ([]byte, error) {
		if a[1] == "ls" {
			return []byte("sha256:i1\nsha256:i2\n"), nil
		}
		for _, x := range a {
			if x == "pull" {
				t.Errorf("pulled: %v", a)
			}
		}
		return []byte("sha256:i1 [\"sha256:aa\",\"sha256:bb\"]\nsha256:i2 [\"sha256:bb\",\"sha256:cc\"]\nsha256:i3 null\n"), nil
	}}
	got, err := cli.HostLayerImages(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(got["sha256:aa"], []string{"sha256:i1"}) || !slices.Equal(got["sha256:bb"], []string{"sha256:i1", "sha256:i2"}) || len(got) != 3 {
		t.Fatalf("index %v", got)
	}
}

// saveStream is a fake `docker save`: it writes each image's tar to the stream by the image id asked.
func saveStream(t *testing.T, images map[string]map[string]string, saved *[]string) func(context.Context, io.Writer, string, ...string) error {
	return func(_ context.Context, w io.Writer, _ string, a ...string) error {
		if a[0] != "save" || len(a) != 2 {
			t.Errorf("argv %v", a)
		}
		*saved = append(*saved, a[1])
		files, ok := images[a[1]]
		if !ok {
			return errors.New("No such image")
		}
		tw := tar.NewWriter(w)
		names := make([]string, 0, len(files))
		for n := range files {
			names = append(names, n)
		}
		slices.Sort(names)
		for _, n := range names {
			if err := tw.WriteHeader(&tar.Header{Name: n, Mode: 0o644, Size: int64(len(files[n])), Typeflag: tar.TypeReg}); err != nil {
				return err
			}
			if _, err := tw.Write([]byte(files[n])); err != nil {
				return err
			}
		}
		return tw.Close()
	}
}

func pullDir(t *testing.T) string {
	t.Helper()
	d := t.TempDir()
	if err := os.MkdirAll(filepath.Join(d, "blobs", "sha256"), 0o700); err != nil {
		t.Fatal(err)
	}
	return d
}

// A saved image's wanted layers land in dir under their diff id, whatever the layout names them
// (blobs/sha256/<diff id> or <id>/layer.tar); a layer nobody asked for is never written; a file
// named like a wanted diff id whose bytes are not it is dropped; the second image is not saved when
// the first held everything.
func TestExtractHostLayersKeepsOnlyWhatIsWantedAndProven(t *testing.T) {
	base1, base2, legacy, other := "base layer one", "base layer two", "legacy layer", "a layer nobody wants"
	images := map[string]map[string]string{
		"sha256:i1": {
			"blobs/sha256/" + hexOf(base1): base1,
			"blobs/sha256/" + hexOf(other): other,
			"blobs/sha256/" + hexOf(base2): "not the bytes its name says",
			"abc123/layer.tar":             legacy,
			"manifest.json":                "[]",
		},
		"sha256:i2": {"blobs/sha256/" + hexOf(base2): base2},
	}
	var saved []string
	cli := CLI{Stream: saveStream(t, images, &saved)}
	index := map[string][]string{"sha256:" + hexOf(base1): {"sha256:i1"}, "sha256:" + hexOf(legacy): {"sha256:i1"}, "sha256:" + hexOf(base2): {"sha256:i1", "sha256:i2"}}
	want := []string{"sha256:" + hexOf(base1), "sha256:" + hexOf(legacy), "sha256:" + hexOf(base2)}
	dir := pullDir(t)
	got, err := cli.ExtractHostLayers(context.Background(), index, want, dir)
	if err != nil {
		t.Fatal(err)
	}
	for id, plain := range map[string]string{"sha256:" + hexOf(base1): base1, "sha256:" + hexOf(legacy): legacy, "sha256:" + hexOf(base2): base2} {
		b, err := os.ReadFile(got[id])
		if err != nil || string(b) != plain {
			t.Fatalf("layer %s: %q, %v", id[:12], b, err)
		}
		if rel, _ := filepath.Rel(dir, got[id]); strings.HasPrefix(rel, "..") {
			t.Fatalf("%s is outside dir", got[id])
		}
	}
	if _, err := os.Stat(filepath.Join(dir, "blobs", "sha256", hexOf(other))); err == nil {
		t.Fatal("a layer nobody asked for was written")
	}
	// i1 held two of three; the lying copy of base2 in i1 was dropped, so i2 is saved for it.
	if !slices.Equal(saved, []string{"sha256:i1", "sha256:i2"}) {
		t.Fatalf("saved %v", saved)
	}
	entries, _ := os.ReadDir(filepath.Join(dir, "blobs", "sha256"))
	if len(entries) != 3 {
		t.Fatalf("dir holds %d files, want the 3 proven layers only", len(entries))
	}
}

// The images to save are few: one that holds every wanted layer is saved alone.
func TestExtractHostLayersSavesTheFewestImages(t *testing.T) {
	a, b := "layer a", "layer b"
	images := map[string]map[string]string{
		"sha256:big":   {"blobs/sha256/" + hexOf(a): a, "blobs/sha256/" + hexOf(b): b},
		"sha256:small": {"blobs/sha256/" + hexOf(a): a},
	}
	var saved []string
	cli := CLI{Stream: saveStream(t, images, &saved)}
	// big holds both layers and small only a, so big is the only save.
	index := map[string][]string{"sha256:" + hexOf(a): {"sha256:small", "sha256:big"}, "sha256:" + hexOf(b): {"sha256:big"}}
	_, err := cli.ExtractHostLayers(context.Background(), index, []string{"sha256:" + hexOf(a), "sha256:" + hexOf(b)}, pullDir(t))
	if err != nil || !slices.Equal(saved, []string{"sha256:big"}) {
		t.Fatalf("saved %v err %v", saved, err)
	}
}

// A wanted id that is not a sha256 diff id never reaches a file name, and an image whose save fails
// leaves its layers out without failing the others.
func TestExtractHostLayersRefusesOddIDsAndSurvivesAFailedSave(t *testing.T) {
	a := "layer a"
	images := map[string]map[string]string{"sha256:ok": {"blobs/sha256/" + hexOf(a): a}}
	var saved []string
	cli := CLI{Stream: saveStream(t, images, &saved)}
	idA := "sha256:" + hexOf(a)
	index := map[string][]string{idA: {"sha256:ok"}, "sha256:../../etc/passwd": {"sha256:ok"}, "sha256:gone": {"sha256:missing"}}
	dir := pullDir(t)
	got, err := cli.ExtractHostLayers(context.Background(), index, []string{"sha256:../../etc/passwd", "sha256:gone", idA}, dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[idA] == "" {
		t.Fatalf("got %v", got)
	}
}

// A save that dies mid-stream is an error with whatever was proven still returned, and a context
// that ends stops it.
func TestExtractHostLayersReportsADeadSave(t *testing.T) {
	cli := CLI{Stream: func(_ context.Context, w io.Writer, _ string, _ ...string) error {
		_, _ = w.Write([]byte("not a tar at all, and long enough to be read as a header....................................................................................................................................................................................................................................................................................................................................................................................................................................................."))
		return errors.New("docker save: killed")
	}}
	idA := "sha256:" + hexOf("x")
	_, err := cli.ExtractHostLayers(context.Background(), map[string][]string{idA: {"sha256:i1"}}, []string{idA}, pullDir(t))
	if err == nil {
		t.Fatal("a dead save was not reported")
	}
}
