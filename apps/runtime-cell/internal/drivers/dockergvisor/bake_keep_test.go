package dockergvisor

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/compose/sandbox"
)

// dev, 2026-11-29: boat saved a template's disk with the bake catalog (the
// cell's state directory) but without the bake's image (Docker's store), so
// every Run host made from it retired the bake and built the environment
// again. The template's cell keeps the image as a tarball next to the catalog
// before its seal, and a host that adopts the catalog and lacks the image loads
// it from there and boots from the bake.
func TestAHostMadeFromATemplateLoadsTheBakeImagesTheTemplateKept(t *testing.T) {
	d, docker := bakeDriver(t)
	ctx := context.Background()
	setup := machine("claim-setup", bakeEnv)
	boot(t, d, setup, sandbox.Build{Service: "api", Context: project(t), Dockerfile: "Dockerfile"})
	if err := d.PinBakeSource(ctx, setup); err != nil {
		t.Fatal(err)
	}
	image, err := d.Bake(ctx, bakeSpec(setup))
	if err != nil {
		t.Fatal(err)
	}
	g := generationForTest(t, d, image.ImageID)
	if len(g.Images) == 0 {
		t.Fatal("the bake has no image to keep")
	}
	if err := d.Destroy(ctx, setup); err != nil {
		t.Fatal(err)
	}
	stale := filepath.Join(d.keptImagesDir(), "gone.tar")
	if err := os.MkdirAll(d.keptImagesDir(), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(stale, []byte("an image no bake names"), 0o600); err != nil {
		t.Fatal(err)
	}
	if n, err := d.KeepBakeImages(ctx); err != nil || n != len(g.Images) {
		t.Fatalf("kept %d of %d images: %v", n, len(g.Images), err)
	}
	if n, err := d.KeepBakeImages(ctx); err != nil || n != 0 {
		t.Fatalf("a second keep wrote %d images again: %v", n, err)
	}
	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Fatalf("the tarball of an image no bake names was kept: %v", err)
	}
	if err := d.Close(); err != nil {
		t.Fatal(err)
	}
	// The saved disk: the catalog and the tarballs, no image in Docker.
	docker.mu.Lock()
	for _, ref := range g.Images {
		delete(docker.images, ref)
	}
	docker.mu.Unlock()
	cfg := d.cfg
	cfg.CellID, cfg.BakeAdoptOrg = "cell-2", bakeOrg
	host, err := New(ctx, docker, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer host.Close()
	host.hooksForTest().adoptPollEvery, host.hooksForTest().adoptWait = 5*time.Millisecond, 200*time.Millisecond
	recovered, err := host.RecoverBakes(ctx)
	if err != nil || len(recovered) != 1 || recovered[0].ImageID != image.ImageID {
		t.Fatalf("the template's bake was retired although its image was kept: %v %v", recovered, err)
	}
	for _, ref := range g.Images {
		if present, _ := docker.ImagePresent(ctx, ref); !present {
			t.Fatalf("the kept image %s was not loaded", ref)
		}
	}
}
