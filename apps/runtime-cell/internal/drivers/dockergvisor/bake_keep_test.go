package dockergvisor

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/bakecatalog"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/compose/sandbox"
)

// dev, 2026-11-29: a provider saved a template's disk with the bake catalog (the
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
	if n, err := d.KeepBakeImages(ctx); err != nil || n.Wrote != len(g.Images) || n.Kept != len(g.Images) || n.Wanted != len(g.Images) {
		t.Fatalf("kept %+v of %d images: %v", n, len(g.Images), err)
	}
	// Already on disk: nothing is written again, and they still count as kept (the seal's ack says so).
	if n, err := d.KeepBakeImages(ctx); err != nil || n.Wrote != 0 || n.Kept != len(g.Images) {
		t.Fatalf("a second keep wrote %d images again, kept %d: %v", n.Wrote, n.Kept, err)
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
	// The images load in the background: the cell does not wait for them.
	for _, ref := range g.Images {
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			if present, _ := docker.ImagePresent(ctx, ref); present {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}
		if present, _ := docker.ImagePresent(ctx, ref); !present {
			t.Fatalf("the kept image %s was not loaded", ref)
		}
	}
}

// One image Docker no longer has (an older bake's) must not stop the others
// from being kept: the keep writes what it can, goes past the failure and says
// how many it wrote.
func TestKeepBakeImagesWritesTheOthersWhenOneImageFailsToSave(t *testing.T) {
	d, docker := bakeDriver(t)
	ctx := context.Background()
	g := bakecatalog.Generation{
		Cell: "cell-1", Org: bakeOrg, Environment: bakeEnv, SHA: strings.Repeat("a", 40), RecipeSHA: "r", Nonce: strings.Repeat("1", 24),
		Images: map[string]string{}, Volumes: map[string]string{},
	}
	g.ID = generationID(g.Cell, g.Org, g.Environment, g.SHA, g.Nonce)
	fps := map[string]string{"api": strings.Repeat("1", 64), "web": strings.Repeat("2", 64), "worker": strings.Repeat("3", 64)}
	docker.mu.Lock()
	for _, fp := range fps {
		g.Images[fp] = generationImage(g, fp)
		docker.images[g.Images[fp]] = true
	}
	docker.mu.Unlock()
	labels := envLabels(g.Cell, g.Org, g.Environment)
	labels[labelBakeSHA], labels[labelBakeVolume], labels[labelBakeGeneration] = g.SHA, "pgdata", g.Nonce
	g.Volumes["pgdata"] = generationVolume(g, "pgdata")
	docker.mu.Lock()
	docker.volumes[g.Volumes["pgdata"]] = memVolume{labels: labels, data: "seed", marker: g.Nonce}
	docker.mu.Unlock()
	if err := d.publishGeneration(ctx, g); err != nil {
		t.Fatal(err)
	}
	docker.mu.Lock()
	delete(docker.images, g.Images[fps["web"]])
	docker.mu.Unlock()
	n, err := d.KeepBakeImages(ctx)
	if err == nil {
		t.Fatal("a missing image was not reported")
	}
	if n.Wrote != 2 || n.Kept != 2 || n.Wanted != 3 {
		t.Fatalf("kept %+v, want 2 of 3 (all but the lost one): %v", n, err)
	}
	for name, fp := range fps {
		_, statErr := os.Stat(filepath.Join(d.keptImagesDir(), keptImageFile(g.Images[fp])))
		if (name == "web") != os.IsNotExist(statErr) {
			t.Fatalf("image %s: tarball stat %v", name, statErr)
		}
	}
}

// An empty tarball is not a kept image: it is written again.
func TestKeepBakeImagesWritesAgainAnEmptyTarball(t *testing.T) {
	d, _ := bakeDriver(t)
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
	if err := os.MkdirAll(d.keptImagesDir(), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, ref := range g.Images {
		if err := os.WriteFile(filepath.Join(d.keptImagesDir(), keptImageFile(ref)), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if n, err := d.KeepBakeImages(ctx); err != nil || n.Wrote != len(g.Images) {
		t.Fatalf("wrote %d of %d empty tarballs again: %v", n.Wrote, len(g.Images), err)
	}
}
