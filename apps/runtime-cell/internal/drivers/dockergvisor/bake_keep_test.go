package dockergvisor

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/bakecatalog"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/compose/sandbox"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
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

// dev, 2026-12-08: a setup host made from an environment's own template held
// the bake's images twice, loaded in Docker and as the template's tarballs, and
// the setup's build ended disk_capacity three times, 0.1-0.9 GB short of the
// margin. Under the margin the copies Docker already holds go first; a tarball
// whose image Docker does not hold stays.
func TestUnderTheMarginAHostMadeFromATemplateDropsTheTarballsOfImagesItLoaded(t *testing.T) {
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
	if err := d.Destroy(ctx, setup); err != nil {
		t.Fatal(err)
	}
	if _, err := d.KeepBakeImages(ctx); err != nil {
		t.Fatal(err)
	}
	if err := d.Close(); err != nil {
		t.Fatal(err)
	}
	docker.mu.Lock()
	for _, ref := range g.Images {
		delete(docker.images, ref)
	}
	docker.mu.Unlock()
	// A tarball of an image this host never loads: not the reclaim's to remove.
	other := filepath.Join(d.keptImagesDir(), keptImageFile("kodus-bake/other:never-loaded"))
	if err := os.WriteFile(other, []byte("not loaded"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := d.cfg
	cfg.CellID, cfg.BakeAdoptOrg, cfg.DiskMinFreeBytes = "cell-2", bakeOrg, 5<<30
	host, err := New(ctx, docker, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer host.Close()
	host.hooksForTest().adoptPollEvery, host.hooksForTest().adoptWait = 5*time.Millisecond, 200*time.Millisecond
	var free atomic.Int64
	free.Store(9 << 30)
	host.hooksForTest().freeBytes = func(string) (int64, error) { return free.Load(), nil }
	if _, err := host.RecoverBakes(ctx); err != nil {
		t.Fatal(err)
	}
	if err := host.awaitKeptImages(ctx, g); err != nil {
		t.Fatal(err)
	}
	tarballs := func() []string {
		var out []string
		for _, ref := range g.Images {
			if _, err := os.Stat(filepath.Join(host.keptImagesDir(), keptImageFile(ref))); err == nil {
				out = append(out, ref)
			}
		}
		return out
	}
	if got := tarballs(); len(got) != len(g.Images) {
		t.Fatalf("the template's tarballs before the disk is short: %v", got)
	}
	// Still short after the reclaim (the fake disk does not grow): refused, but the loaded copies are gone.
	if err := host.diskShort(ctx); !errors.Is(err, driver.ErrDiskCapacity) {
		t.Fatalf("diskShort: %v", err)
	}
	if got := tarballs(); len(got) != 0 {
		t.Fatalf("tarballs of images Docker holds were kept under the margin: %v", got)
	}
	if _, err := os.Stat(other); err != nil {
		t.Fatalf("the tarball of an image never loaded was removed: %v", err)
	}
	c, err := host.catalogFor(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, eligible, _ := c.Lookup(g.ID); !eligible {
		t.Fatalf("the idle bake %s lost eligibility under the margin", g.ID)
	}
	docker.mu.Lock()
	defer docker.mu.Unlock()
	for _, ref := range g.Images {
		if !host.keptFailed(ref) || docker.images[ref] {
			t.Fatalf("the idle bake's image %s stayed in Docker under the margin", ref)
		}
	}
}

// Under the margin, a bake a claim holds stays eligible on a host bound to one org, but its images leave Docker and are
// given up on: the pull request's claim that pins it for its life had missed it (dev 2026-12-11, a lockfile change beside
// 18.7 GB of the template's image). A host bound to no org keeps every bake: another org's claim may come for it.
func TestUnderTheMarginAHeldBakeLosesItsImagesOnlyOnAHostBoundToOneOrg(t *testing.T) {
	for _, bound := range []bool{true, false} {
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
		if err := d.Destroy(ctx, setup); err != nil {
			t.Fatal(err)
		}
		c, err := d.catalogFor(ctx)
		if err != nil {
			t.Fatal(err)
		}
		_, release, _ := c.Hold(g.ID, g.Org, g.Environment)
		if bound {
			d.cfg.BakeAdoptOrg = bakeOrg
		}
		d.cfg.DiskMinFreeBytes = 5 << 30
		d.hooksForTest().freeBytes = func(string) (int64, error) { return 9 << 30, nil }
		if err := d.diskShort(ctx); !errors.Is(err, driver.ErrDiskCapacity) {
			t.Fatalf("bound %v: diskShort: %v", bound, err)
		}
		if _, eligible, _ := c.Lookup(g.ID); !eligible {
			t.Fatalf("bound %v: the held bake was retired under the margin", bound)
		}
		docker.mu.Lock()
		for _, ref := range g.Images {
			if docker.images[ref] == bound {
				t.Fatalf("bound %v: the held bake's image %s present=%v", bound, ref, docker.images[ref])
			}
			if d.keptFailed(ref) != bound {
				t.Fatalf("bound %v: the held bake's image %s given up on=%v", bound, ref, d.keptFailed(ref))
			}
		}
		docker.mu.Unlock()
		release()
	}
}

// A claim pinned to a bake whose image went for the disk builds that service, where a missing image it was never told
// about stops it (TestMissingManifestImageNeverRebuildsUnderTheSameGeneration).
func TestABakeImageDroppedForTheDiskIsBuiltByTheNextClaim(t *testing.T) {
	d, docker := bakeDriver(t)
	ctx := context.Background()
	setup := machine("claim-setup", bakeEnv)
	b := sandbox.Build{Service: "api", Context: project(t), Dockerfile: "Dockerfile"}
	boot(t, d, setup, b)
	if err := d.PinBakeSource(ctx, setup); err != nil {
		t.Fatal(err)
	}
	image, err := d.Bake(ctx, bakeSpec(setup))
	if err != nil {
		t.Fatal(err)
	}
	if err := d.Destroy(ctx, setup); err != nil {
		t.Fatal(err)
	}
	d.cfg.BakeAdoptOrg = bakeOrg
	if d.dropBakeImages(ctx) == 0 {
		t.Fatal("no bake image dropped")
	}
	ref := machine("claim-pr", bakeEnv)
	ref.ImageID = image.ImageID
	before := len(docker.builds)
	if _, _, err := d.build(ctx, ref, []sandbox.Build{b}, "net", "resolv", bakeSubnet, nil, nil); err != nil {
		t.Fatalf("the claim failed instead of building: %v", err)
	}
	if len(docker.builds) == before {
		t.Fatal("the claim did not build the dropped image")
	}
}

func TestReclaimDiskDropsIdleBakeImagesOnlyUnderTheMargin(t *testing.T) {
	for _, short := range []bool{false, true} {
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
		if err := d.Destroy(ctx, setup); err != nil {
			t.Fatal(err)
		}
		d.cfg.BakeAdoptOrg = bakeOrg
		d.cfg.DiskMinFreeBytes = 5 << 30
		free := int64(50 << 30)
		if short {
			free = 9 << 30
		}
		d.hooksForTest().freeBytes = func(string) (int64, error) { return free, nil }
		if err := d.ReclaimDisk(); err != nil {
			t.Fatalf("short %v: ReclaimDisk: %v", short, err)
		}
		c, err := d.catalogFor(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if _, eligible, _ := c.Lookup(g.ID); !eligible {
			t.Fatalf("short %v: the bake eligible=%v after ReclaimDisk", short, eligible)
		}
		docker.mu.Lock()
		for _, ref := range g.Images {
			if docker.images[ref] == short {
				t.Fatalf("short %v: the bake's image %s present=%v after ReclaimDisk", short, ref, docker.images[ref])
			}
		}
		docker.mu.Unlock()
	}
}

func TestFailedRemovalCanRetryWithoutLosingTheRebuildMarker(t *testing.T) {
	var d Driver
	const ref = "api:kept"
	d.kept.begin("api", ref)
	if d.kept.evict(ref) {
		t.Fatal("evicted during load")
	}
	d.kept.finish(ref, false)
	if !d.kept.evict(ref) || d.kept.evict(ref) {
		t.Fatal("expected one removal in flight")
	}
	d.kept.removalFailed(ref)
	if !d.keptFailed(ref) {
		t.Fatal("lost the rebuild marker after a failed removal")
	}
	if !d.kept.evict(ref) || !d.keptFailed(ref) {
		t.Fatal("retry must still allow a rebuild")
	}
	if d.kept.evict(ref) {
		t.Fatal("retried without a failure")
	}
}
