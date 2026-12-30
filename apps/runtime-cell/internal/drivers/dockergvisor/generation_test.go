package dockergvisor

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/drivers/dockergvisor/buildstate"

	"golang.org/x/sys/unix"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/bakecatalog"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/compose/sandbox"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/dockercli"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
)

func TestRestartCleansOnlyOwnedPendingCatalogFiles(t *testing.T) {
	d, docker := bakeDriver(t)
	ctx := context.Background()
	if _, err := d.catalogFor(ctx); err != nil {
		t.Fatal(err)
	}
	if err := d.Close(); err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(d.workDir(), "bake-catalog")
	for i := 0; i < 260; i++ {
		name := fmt.Sprintf("pending-%024x", i)
		if err := os.WriteFile(filepath.Join(root, name), []byte("interrupted write"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(root, "unrelated"), []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	restarted, err := New(ctx, docker, d.cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer restarted.Close()
	if _, err := restarted.RecoverBakes(ctx); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), "pending-") {
			t.Fatal("pending manifest left behind")
		}
	}
	if raw, err := os.ReadFile(filepath.Join(root, "unrelated")); err != nil || string(raw) != "keep" {
		t.Fatal("unrelated file changed")
	}
}

func generationForTest(t *testing.T, d *Driver, id string) bakecatalog.Generation {
	t.Helper()
	c, err := d.catalogFor(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	g, ok, _ := c.Lookup(id)
	if !ok {
		t.Fatal("generation absent")
	}
	return g
}

func installGenerationForTest(t *testing.T, d *Driver, docker *memDocker) string {
	t.Helper()
	g := bakecatalog.Generation{Cell: "cell-1", Org: bakeOrg, Environment: bakeEnv, SHA: strings.Repeat("a", 40), RecipeSHA: "r", Nonce: strings.Repeat("1", 24), Images: map[string]string{}, Volumes: map[string]string{}}
	g.ID = generationID(g.Cell, g.Org, g.Environment, g.SHA, g.Nonce)
	labels := envLabels(g.Cell, g.Org, g.Environment)
	labels[labelBakeSHA], labels[labelBakeVolume], labels[labelBakeGeneration] = g.SHA, "pgdata", g.Nonce
	name := generationVolume(g, "pgdata")
	g.Volumes["pgdata"] = name
	docker.volumes[name] = memVolume{labels: labels, data: "seed", marker: g.Nonce}
	if err := d.publishGeneration(context.Background(), g); err != nil {
		t.Fatal(err)
	}
	return g.ID
}

// A bake of a SHA-256 repository's commit is a valid generation, its data is found by its id, and the id fits the protocol's 128 characters.
func TestABakeOfASHA256CommitIsAGeneration(t *testing.T) {
	d, docker := bakeDriver(t)
	spec := bakeSpec(bakeWithData(t, d, docker, "claim-sha256", "seed"))
	spec.SHA = strings.Repeat("ab", 32)
	img, err := d.Bake(context.Background(), spec)
	if err != nil {
		t.Fatal(err)
	}
	if len(img.ImageID) != 125 {
		t.Errorf("the image id has %d characters: %s", len(img.ImageID), img.ImageID)
	}
	if g := generationForTest(t, d, img.ImageID); g.SHA != spec.SHA {
		t.Errorf("the generation is of %q", g.SHA)
	}
	ref := machine("claim-base", bakeEnv)
	ref.ImageID = img.ImageID
	if got, err := d.pinnedBakeSHA(ref); err != nil || got != spec.SHA {
		t.Errorf("the pin reads %q, %v", got, err)
	}
}

// Repeating a setup at the same source SHA used to overwrite the seed
// behind an existing concrete image ID.
func TestSameSHABakesHaveDifferentImmutableIdentities(t *testing.T) {
	d, docker := bakeDriver(t)
	first := bakeWithData(t, d, docker, "claim-first", "first seed")
	a, err := d.Bake(context.Background(), bakeSpec(first))
	if err != nil {
		t.Fatal(err)
	}
	second := bakeWithData(t, d, docker, "claim-second", "second seed")
	b, err := d.Bake(context.Background(), bakeSpec(second))
	if err != nil {
		t.Fatal(err)
	}
	if a.ImageID == b.ImageID {
		t.Fatal("same-SHA bake replaced an existing generation")
	}
}

func TestGenerationCatalogRecoversOnlyVerifiedBakes(t *testing.T) {
	for _, fault := range []string{"none", "surviving holder"} {
		t.Run(fault, func(t *testing.T) {
			d, docker := bakeDriver(t)
			setup := bakeWithData(t, d, docker, "claim-setup", "seed")
			image, err := d.Bake(context.Background(), bakeSpec(setup))
			if err != nil {
				t.Fatal(err)
			}
			if err := d.Destroy(context.Background(), setup); err != nil {
				t.Fatal(err)
			}
			if err := d.Close(); err != nil {
				t.Fatal(err)
			}
			if fault == "surviving holder" {
				docker.plant(dockercli.Container{Name: "old-holder", Labels: map[string]string{"kodus.cell": "cell-1", labelMachine: "old-holder"}})
			}
			restarted, err := New(context.Background(), docker, d.cfg)
			if err != nil {
				t.Fatal(err)
			}
			defer restarted.Close()
			recovered, err := restarted.RecoverBakes(context.Background())
			if fault != "none" {
				if err == nil || len(recovered) != 0 {
					t.Fatalf("unsafe recovery: %v %v", recovered, err)
				}
				return
			}
			if err != nil || len(recovered) != 1 || recovered[0].ImageID != image.ImageID || !recovered[0].Current {
				t.Fatalf("recovered %v %v", recovered, err)
			}
			ref := machine("claim-after-restart", bakeEnv)
			ref.ImageID = image.ImageID
			if n, err := restarted.restoreData(context.Background(), ref, ref.MachineID, []string{"pgdata"}); err != nil || n != 1 {
				t.Fatalf("restored %d %v", n, err)
			}
		})
	}
}

func TestGenerationCatalogHasOnlyOneController(t *testing.T) {
	d, docker := bakeDriver(t)
	if _, err := d.catalogFor(context.Background()); err != nil {
		t.Fatal(err)
	}
	second, err := New(context.Background(), docker, d.cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	if _, err := second.RecoverBakes(context.Background()); err == nil {
		t.Fatal("two controllers opened the same catalog")
	}
	if err := d.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := second.RecoverBakes(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func TestLiveMachineRetainsItsGenerationAcrossSameSHABake(t *testing.T) {
	d, docker := bakeDriver(t)
	ctx := context.Background()
	setup := bakeWithData(t, d, docker, "claim-setup", "old seed")
	first, err := d.Bake(ctx, bakeSpec(setup))
	if err != nil {
		t.Fatal(err)
	}
	s := spec()
	s.EnvironmentID = bakeEnv
	s.ClaimID = "claim-held"
	s.ImageID = first.ImageID
	n, err := d.PrepareClaim(ctx, driver.ClaimNetworkSpec{CellID: s.CellID, OrgID: s.OrgID, ClaimID: s.ClaimID})
	if err != nil {
		t.Fatal(err)
	}
	s.ClaimGroupID = n.WorkloadGroupID
	ref, err := d.Create(ctx, s)
	if err != nil {
		t.Fatal(err)
	}
	next := bakeWithData(t, d, docker, "claim-setup-next", "new seed")
	second, err := d.Bake(ctx, bakeSpec(next))
	if err != nil {
		t.Fatal(err)
	}
	if second.ImageID == first.ImageID {
		t.Fatal("rebake reused identity")
	}
	if err := d.AcknowledgeBake(ctx, second.ImageID); err != nil {
		t.Fatal(err)
	}
	if n, err := d.restoreData(ctx, ref, ref.MachineID, []string{"pgdata"}); err != nil || n != 1 {
		t.Fatalf("old retained seed unavailable: %d %v", n, err)
	}
	v, _ := docker.volume(projectVolume(ref.MachineID, "pgdata"))
	if v.data != "old seed" {
		t.Fatal("new seed substituted")
	}
	if err := d.Destroy(ctx, ref); err != nil {
		t.Fatal(err)
	}
	if err := d.ReleaseClaim(ctx, n); err != nil {
		t.Fatal(err)
	}
	if err := d.pruneGenerations(ctx); err != nil {
		t.Fatal(err)
	}
	if _, _, err := d.holdGeneration(ctx, ref); !errors.Is(err, ErrBakeDataUnavailable) {
		t.Fatal("released non-current generation stayed eligible")
	}
}

type pausedGenerationCopy struct {
	*memDocker
	started, finish chan struct{}
}

func (m *pausedGenerationCopy) CopyVolumeGeneration(ctx context.Context, runtime, helper, from, to string, labels map[string]string, parent, expected, write string) error {
	if expected != "" {
		close(m.started)
		select {
		case <-m.finish:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return m.memDocker.CopyVolumeGeneration(ctx, runtime, helper, from, to, labels, parent, expected, write)
}

func TestInFlightCopyRetainsItsSourceWhileANewBakePublishes(t *testing.T) {
	d, docker := bakeDriver(t)
	ctx := context.Background()
	setup := bakeWithData(t, d, docker, "claim-setup", "old seed")
	first, err := d.Bake(ctx, bakeSpec(setup))
	if err != nil {
		t.Fatal(err)
	}
	ref := machine("claim-copy", bakeEnv)
	ref.ImageID = first.ImageID
	paused := &pausedGenerationCopy{memDocker: docker, started: make(chan struct{}), finish: make(chan struct{})}
	d.d = paused
	done := make(chan error, 1)
	go func() { _, err := d.restoreData(ctx, ref, ref.MachineID, []string{"pgdata"}); done <- err }()
	<-paused.started
	next := bakeWithData(t, d, docker, "claim-next", "new seed")
	if _, err := d.Bake(ctx, bakeSpec(next)); err != nil {
		close(paused.finish)
		t.Fatal(err)
	}
	close(paused.finish)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	v, _ := docker.volume(projectVolume(ref.MachineID, "pgdata"))
	if v.data != "old seed" {
		t.Fatal("copy used a different generation")
	}
}

func TestMissingManifestImageNeverRebuildsUnderTheSameGeneration(t *testing.T) {
	d, docker := bakeDriver(t)
	ctx := context.Background()
	setup := machine("claim-setup", bakeEnv)
	b := sandbox.Build{Service: "api", Context: project(t), Dockerfile: "Dockerfile"}
	boot(t, d, setup, b)
	if err := d.PinBakeSource(t.Context(), setup); err != nil {
		t.Fatal(err)
	}
	image, err := d.Bake(ctx, bakeSpec(setup))
	if err != nil {
		t.Fatal(err)
	}
	g := generationForTest(t, d, image.ImageID)
	for _, name := range g.Images {
		delete(docker.images, name)
	}
	ref := machine("claim-base", bakeEnv)
	ref.ImageID = image.ImageID
	before := len(docker.builds)
	_, _, err = d.build(ctx, ref, []sandbox.Build{b}, "net", "resolv", bakeSubnet, nil, nil)
	if !errors.Is(err, ErrBakeDataUnavailable) || len(docker.builds) != before {
		t.Fatalf("missing member rebuilt: builds=%d err=%v", len(docker.builds)-before, err)
	}
}

type failedGenerationPrune struct {
	*memDocker
	fail bool
}

func (d *failedGenerationPrune) VolumeRemove(ctx context.Context, names ...string) error {
	if d.fail {
		for _, name := range names {
			if strings.HasPrefix(name, "kodus-bake-") {
				return errors.New("backend unavailable")
			}
		}
	}
	return d.memDocker.VolumeRemove(ctx, names...)
}

func TestRetiredArtifactsRemainDurablyRetryable(t *testing.T) {
	d, docker := bakeDriver(t)
	ctx := context.Background()
	first := bakeWithData(t, d, docker, "claim-first", "old")
	old, err := d.Bake(ctx, bakeSpec(first))
	if err != nil {
		t.Fatal(err)
	}
	failing := &failedGenerationPrune{memDocker: docker, fail: true}
	d.d = failing
	second := bakeWithData(t, d, docker, "claim-second", "new")
	nextImage, err := d.Bake(ctx, bakeSpec(second))
	if err != nil {
		t.Fatal(err)
	}
	if err := d.AcknowledgeBake(ctx, nextImage.ImageID); err == nil {
		t.Fatal("fixture prune should fail")
	}
	c, err := d.catalogFor(ctx)
	if err != nil {
		t.Fatal(err)
	}
	_, eligible, retired := c.Lookup(old.ImageID)
	if !retired {
		t.Fatal("failed deletion lost its journal")
	}
	if eligible {
		t.Fatal("retired generation remained eligible")
	}
	failing.fail = false
	if err := d.pruneGenerations(ctx); err != nil {
		t.Fatal(err)
	}
	if _, retired, _ := c.Counts(); retired != 0 {
		t.Fatal("successful cleanup retained stale journal")
	}
}

func TestUnpublishedCrashArtifactsAreCleanupOnlyAfterRestart(t *testing.T) {
	d, docker := bakeDriver(t)
	ctx := context.Background()
	id := installGenerationForTest(t, d, docker)
	old := generationForTest(t, d, id)
	pending := old
	pending.Nonce = strings.Repeat("2", 24)
	pending.ID = generationID(pending.Cell, pending.Org, pending.Environment, pending.SHA, pending.Nonce)
	pending.Volumes = map[string]string{"pgdata": generationVolume(pending, "pgdata")}
	release, err := d.stageGeneration(ctx, pending)
	if err != nil {
		t.Fatal(err)
	}
	// The process died after journal publication, before creating artifacts.
	release()
	if err := d.Close(); err != nil {
		t.Fatal(err)
	}
	restarted, err := New(ctx, docker, d.cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer restarted.Close()
	recovered, err := restarted.RecoverBakes(ctx)
	if err != nil || len(recovered) != 1 || recovered[0].ImageID != old.ID {
		t.Fatalf("partial generation recovered: %v %v", recovered, err)
	}
	if _, retired, _ := restarted.catalog.Counts(); retired != 0 {
		t.Fatal("crash journal not drained")
	}
}

func TestCatalogQuarantinesFIFOAndSymlinkWithoutOpeningThem(t *testing.T) {
	for _, kind := range []string{"fifo", "symlink"} {
		t.Run(kind, func(t *testing.T) {
			d, docker := bakeDriver(t)
			ctx := context.Background()
			if _, err := d.catalogFor(ctx); err != nil {
				t.Fatal(err)
			}
			if err := d.Close(); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(d.workDir(), "bake-catalog", bakecatalog.FileName)
			if kind == "fifo" {
				if err := unix.Mkfifo(path, 0o600); err != nil {
					t.Fatal(err)
				}
			} else {
				if err := os.Symlink("lock", path); err != nil {
					t.Fatal(err)
				}
			}
			restarted, err := New(ctx, docker, d.cfg)
			if err != nil {
				t.Fatal(err)
			}
			defer restarted.Close()
			// Never opened, never fatal: set aside, the cell starts empty.
			if recovered, err := restarted.RecoverBakes(ctx); err != nil || len(recovered) != 0 {
				t.Fatalf("an unsafe catalog stopped the cell: %v %v", recovered, err)
			}
			if _, err := os.Lstat(filepath.Join(d.workDir(), "bake-catalog", bakecatalog.FileName)); !os.IsNotExist(err) {
				t.Fatal("the unsafe catalog was left in place")
			}
		})
	}
}

func TestPostRenameSyncFailurePreservesPotentiallyCommittedGeneration(t *testing.T) {
	d, docker := bakeDriver(t)
	ctx := context.Background()
	id := installGenerationForTest(t, d, docker)
	g := generationForTest(t, d, id)
	c, _ := d.catalogFor(ctx)
	d.hooksForTest().syncCatalogDir = func(*os.File) error { return errors.New("fsync failed after rename") }
	if err := d.publishGeneration(ctx, g); !errors.Is(err, bakecatalog.ErrCommitUncertain) {
		t.Fatalf("lost commit uncertainty: %v", err)
	}
	if c.Current(g.Org, g.Environment) != id {
		t.Fatal("potential commit rolled back in memory")
	}
	if _, ok := docker.volume(g.Volumes["pgdata"]); !ok {
		t.Fatal("potentially committed artifact removed")
	}
	if err := d.Close(); err != nil {
		t.Fatal(err)
	}
	restarted, err := New(ctx, docker, d.cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer restarted.Close()
	recovered, err := restarted.RecoverBakes(ctx)
	if err != nil || len(recovered) != 1 || recovered[0].ImageID != id {
		t.Fatalf("cannot recover committed generation: %v %v", recovered, err)
	}
}

func TestFullBakeUncertaintyKeepsTheAgentsPreviousLatestUsable(t *testing.T) {
	d, docker := bakeDriver(t)
	ctx := context.Background()
	first := bakeWithData(t, d, docker, "claim-first", "old seed")
	old, err := d.Bake(ctx, bakeSpec(first))
	if err != nil {
		t.Fatal(err)
	}
	if err := d.AcknowledgeBake(ctx, old.ImageID); err != nil {
		t.Fatal(err)
	}
	syncs := 0
	d.hooksForTest().syncCatalogDir = func(f *os.File) error {
		syncs++
		if syncs == 2 {
			return errors.New("one-shot postrename fsync failure")
		}
		return f.Sync()
	}
	next := bakeWithData(t, d, docker, "claim-next", "new seed")
	if _, err := d.Bake(ctx, bakeSpec(next)); !errors.Is(err, bakecatalog.ErrCommitUncertain) {
		t.Fatalf("expected uncertainty: %v", err)
	}
	// The agent did not receive a successful image result and still routes old.
	ref := machine("claim-after-uncertainty", bakeEnv)
	ref.ImageID = old.ImageID
	if n, err := d.restoreData(ctx, ref, ref.MachineID, []string{"pgdata"}); err != nil || n != 1 {
		t.Fatalf("old latest lost: %d %v", n, err)
	}
	v, _ := docker.volume(projectVolume(ref.MachineID, "pgdata"))
	if v.data != "old seed" {
		t.Fatal("old latest substituted")
	}
}

func TestRestartReconcilesTheAgentPointerBeforeAcknowledgement(t *testing.T) {
	d, docker := bakeDriver(t)
	ctx := context.Background()
	first := bakeWithData(t, d, docker, "claim-first", "old seed")
	old, err := d.Bake(ctx, bakeSpec(first))
	if err != nil {
		t.Fatal(err)
	}
	if err := d.AcknowledgeBake(ctx, old.ImageID); err != nil {
		t.Fatal(err)
	}
	second := bakeWithData(t, d, docker, "claim-second", "new seed")
	current, err := d.Bake(ctx, bakeSpec(second))
	if err != nil {
		t.Fatal(err)
	}
	// The agent installed current, then crashed before its acknowledgement.
	if err := d.Destroy(ctx, first); err != nil {
		t.Fatal(err)
	}
	if err := d.Destroy(ctx, second); err != nil {
		t.Fatal(err)
	}
	if err := d.Close(); err != nil {
		t.Fatal(err)
	}
	restarted, err := New(ctx, docker, d.cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer restarted.Close()
	recovered, err := restarted.RecoverBakes(ctx)
	if err != nil || len(recovered) != 1 || recovered[0].ImageID != current.ImageID || !recovered[0].Current {
		t.Fatalf("pointer not reconciled: %v %v", recovered, err)
	}
}

func TestParallelBakesKeepManifestMapsImmutableAndHoldsBounded(t *testing.T) {
	d, docker := bakeDriver(t)
	ctx := context.Background()
	var sources []driver.MachineRef
	for i := 0; i < 8; i++ {
		sources = append(sources, bakeWithData(t, d, docker, fmt.Sprintf("claim-parallel-%d", i), "seed"))
	}
	type outcome struct {
		image driver.ImageRef
		err   error
	}
	done := make(chan outcome, len(sources))
	for _, source := range sources {
		go func(source driver.MachineRef) {
			image, err := d.Bake(ctx, bakeSpec(source))
			done <- outcome{image, err}
		}(source)
	}
	ids := map[string]bool{}
	for range sources {
		result := <-done
		if result.err != nil {
			t.Fatal(result.err)
		}
		if ids[result.image.ImageID] {
			t.Fatal("duplicate generation")
		}
		ids[result.image.ImageID] = true
	}
	c, _ := d.catalogFor(ctx)
	if _, _, held := c.Counts(); held != 0 {
		t.Fatalf("finished bakes leaked %d hold counters", held)
	}
}

// A bake whose volume went missing is cleanup work, not a reason for the
// cell to refuse to start; one still intact is recovered beside it.
func TestRecoveryRetiresABakeWhoseArtifactsAreGone(t *testing.T) {
	d, docker := bakeDriver(t)
	ctx := context.Background()
	setup := bakeWithData(t, d, docker, "claim-setup", "seed")
	image, err := d.Bake(ctx, bakeSpec(setup))
	if err != nil {
		t.Fatal(err)
	}
	g := generationForTest(t, d, image.ImageID)
	if err := d.Destroy(ctx, setup); err != nil {
		t.Fatal(err)
	}
	if err := d.Close(); err != nil {
		t.Fatal(err)
	}
	delete(docker.volumes, g.Volumes["pgdata"])
	restarted, err := New(ctx, docker, d.cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer restarted.Close()
	recovered, err := restarted.RecoverBakes(ctx)
	if err != nil || len(recovered) != 0 {
		t.Fatalf("a bake with a missing volume was recovered or stopped the cell: %v %v", recovered, err)
	}
	if e, r, _ := restarted.catalog.Counts(); e != 0 || r != 0 {
		t.Fatalf("the unusable generation is still in the catalog: %d eligible, %d retired", e, r)
	}
	if refs := bakedRefs(docker, bakeEnv); len(refs) != 0 {
		t.Fatalf("its images were left: %v", refs)
	}
}

// A catalog another cell wrote never stops this cell and is never used.
func TestACatalogOfAnotherCellIsSetAsideAndNeverUsed(t *testing.T) {
	d, docker := bakeDriver(t)
	ctx := context.Background()
	setup := bakeWithData(t, d, docker, "claim-setup", "seed")
	image, err := d.Bake(ctx, bakeSpec(setup))
	if err != nil {
		t.Fatal(err)
	}
	if err := d.Destroy(ctx, setup); err != nil {
		t.Fatal(err)
	}
	if err := d.Close(); err != nil {
		t.Fatal(err)
	}
	cfg := d.cfg
	cfg.CellID = "cell-2"
	other, err := New(ctx, docker, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	recovered, err := other.RecoverBakes(ctx)
	if err != nil || len(recovered) != 0 {
		t.Fatalf("another cell's catalog: %v %v", recovered, err)
	}
	if _, _, err := other.holdGeneration(ctx, driver.MachineRef{ImageID: image.ImageID, Tags: map[string]string{driver.TagOrg: bakeOrg, driver.TagEnv: bakeEnv}}); err == nil {
		t.Fatal("a cell used a bake made by another cell")
	}
	files, _ := filepath.Glob(filepath.Join(other.workDir(), "bake-catalog", bakecatalog.FileName+".foreign-*"))
	if len(files) != 1 {
		t.Fatalf("quarantined files: %v", files)
	}
}

// A Run host made from a template: a new cell id on the template's disk, told
// by the hub which org it serves, boots from the template's bake under the
// names the bake was made with.
func TestAHostMadeFromATemplateAdoptsTheBakeOfItsOrg(t *testing.T) {
	d, docker := bakeDriver(t)
	ctx := context.Background()
	setup := bakeWithData(t, d, docker, "claim-setup", "seed")
	image, err := d.Bake(ctx, bakeSpec(setup))
	if err != nil {
		t.Fatal(err)
	}
	if err := d.Destroy(ctx, setup); err != nil {
		t.Fatal(err)
	}
	if err := d.Close(); err != nil {
		t.Fatal(err)
	}
	cfg := d.cfg
	cfg.CellID, cfg.BakeAdoptOrg = "cell-2", bakeOrg
	host, err := New(ctx, docker, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer host.Close()
	recovered, err := host.RecoverBakes(ctx)
	if err != nil || len(recovered) != 1 || recovered[0].ImageID != image.ImageID || !recovered[0].Current {
		t.Fatalf("the template's bake was not recovered: %v %v", recovered, err)
	}
	ref := machine("claim-run", bakeEnv)
	ref.ImageID = image.ImageID
	if n, err := host.restoreData(ctx, ref, ref.MachineID, []string{"pgdata"}); err != nil || n != 1 {
		t.Fatalf("the template's data was not restored: %d %v", n, err)
	}
	// A new bake on this host stays under the same names, and is valid.
	again := bakeWithData(t, host, docker, "claim-rebake", "second seed")
	spec := bakeSpec(again)
	spec.CellID = "cell-2"
	if next, err := host.Bake(ctx, spec); err != nil || next.ImageID == image.ImageID {
		t.Fatalf("rebake on the adopted catalog: %v %v", next, err)
	}
}

// The same disk, a host told it serves another org: nothing of the template
// is usable, and its artifacts are removed.
func TestAdoptionNeverUsesABakeOfAnotherOrg(t *testing.T) {
	d, docker := bakeDriver(t)
	ctx := context.Background()
	setup := bakeWithData(t, d, docker, "claim-setup", "seed")
	image, err := d.Bake(ctx, bakeSpec(setup))
	if err != nil {
		t.Fatal(err)
	}
	g := generationForTest(t, d, image.ImageID)
	if err := d.Destroy(ctx, setup); err != nil {
		t.Fatal(err)
	}
	if err := d.Close(); err != nil {
		t.Fatal(err)
	}
	cfg := d.cfg
	cfg.CellID, cfg.BakeAdoptOrg = "cell-2", "some-other-org"
	host, err := New(ctx, docker, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer host.Close()
	recovered, err := host.RecoverBakes(ctx)
	if err != nil || len(recovered) != 0 {
		t.Fatalf("another org's bake was recovered: %v %v", recovered, err)
	}
	if _, _, err := host.holdGeneration(ctx, driver.MachineRef{ImageID: image.ImageID, Tags: map[string]string{driver.TagOrg: bakeOrg, driver.TagEnv: bakeEnv}}); err == nil {
		t.Fatal("a host used a bake of an org it does not serve")
	}
	if _, ok := docker.volumes[g.Volumes["pgdata"]]; ok {
		t.Fatal("the other org's data volume was left on the host")
	}
}

// A Run host made from a provider template that reports the host running and
// starts the cell while it is still loading the disk's docker images (the
// bake's 2 GB image came 51 s after the cell started on dev). The cell waits
// for the images its adopted catalog names instead of retiring the bake and
// building the environment again.
func TestAHostMadeFromATemplateWaitsForTheDiskToLoadTheBakeImages(t *testing.T) {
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
		t.Fatal("the bake has no image to wait for")
	}
	if err := d.Destroy(ctx, setup); err != nil {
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
	cfg := d.cfg
	cfg.CellID, cfg.BakeAdoptOrg = "cell-2", bakeOrg
	host, err := New(ctx, docker, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer host.Close()
	host.hooksForTest().adoptPollEvery = 5 * time.Millisecond
	loaded := make(chan struct{})
	go func() {
		defer close(loaded)
		time.Sleep(50 * time.Millisecond)
		docker.mu.Lock()
		for _, ref := range g.Images {
			docker.images[ref] = true
		}
		docker.mu.Unlock()
	}()
	recovered, err := host.RecoverBakes(ctx)
	<-loaded
	if err != nil || len(recovered) != 1 || recovered[0].ImageID != image.ImageID {
		t.Fatalf("the template's bake was retired while its images were loading: %v %v", recovered, err)
	}
}

// A suite host restored from a provider disk took its first claim while the provider was
// still loading the disk's images, and its first build failed builder_failed:
// "No such image" for the cell's own builder. A cell waits at start for the
// images every boot runs, on any host and whether or not it adopted a catalog.
func TestACellWaitsAtStartForItsOwnBuilderImageToLoad(t *testing.T) {
	d, docker := bakeDriver(t)
	builder := "sha256:" + strings.Repeat("b", 64)
	d.cfg.BuilderImage = builder
	docker.mu.Lock()
	docker.unloaded = map[string]bool{builder: true}
	docker.mu.Unlock()
	h := d.hooksForTest()
	h.adoptPollEvery, h.adoptWait = 5*time.Millisecond, 5*time.Second
	loaded := make(chan struct{})
	go func() {
		defer close(loaded)
		time.Sleep(50 * time.Millisecond)
		docker.mu.Lock()
		delete(docker.unloaded, builder)
		docker.mu.Unlock()
	}()
	if _, err := d.RecoverBakes(context.Background()); err != nil {
		t.Fatal(err)
	}
	select {
	case <-loaded:
	default:
		t.Fatal("the cell started before its builder image was loaded")
	}
}

// An image that never comes holds the start no longer than the bound: the
// cell starts, and a build without its builder fails as the platform's.
func TestACellStopsWaitingForItsOwnImagesAtTheBound(t *testing.T) {
	d, docker := bakeDriver(t)
	d.cfg.BuilderImage = "sha256:" + strings.Repeat("b", 64)
	docker.mu.Lock()
	docker.unloaded = map[string]bool{d.cfg.BuilderImage: true}
	docker.mu.Unlock()
	h := d.hooksForTest()
	h.adoptPollEvery, h.adoptWait = 5*time.Millisecond, 30*time.Millisecond
	start := time.Now()
	if _, err := d.RecoverBakes(context.Background()); err != nil {
		t.Fatal(err)
	}
	if waited := time.Since(start); waited > 2*time.Second {
		t.Fatalf("waited %s for an image that never came", waited)
	}
}

// A holder named by repository and digest is docker's to pull when it runs:
// the cell does not hold its start for it, even while docker says it has none.
func TestACellDoesNotWaitForAnImageARegistryServes(t *testing.T) {
	d, docker := bakeDriver(t)
	d.cfg.HolderImage = "docker.io/library/alpine:3.20@sha256:" + strings.Repeat("a", 64)
	docker.mu.Lock()
	docker.unloaded = map[string]bool{d.cfg.HolderImage: true}
	docker.mu.Unlock()
	h := d.hooksForTest()
	h.adoptPollEvery, h.adoptWait = 5*time.Millisecond, 5*time.Second
	start := time.Now()
	if _, err := d.RecoverBakes(context.Background()); err != nil {
		t.Fatal(err)
	}
	if waited := time.Since(start); waited > time.Second {
		t.Fatalf("the start waited %s for an image docker pulls itself", waited)
	}
}

// Images that never come do not hold the cell's start: it starts at once, and
// a claim that needs one builds it (TestAClaimWhoseKeptImageFailedToLoad...).
func TestAHostMadeFromATemplateStopsWaitingForImagesThatNeverCome(t *testing.T) {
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
		t.Fatal("the bake has no image to wait for")
	}
	if err := d.Destroy(ctx, setup); err != nil {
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
	cfg := d.cfg
	cfg.CellID, cfg.BakeAdoptOrg = "cell-2", bakeOrg
	host, err := New(ctx, docker, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer host.Close()
	h := host.hooksForTest()
	h.adoptPollEvery, h.adoptWait = 5*time.Millisecond, 30*time.Millisecond
	start := time.Now()
	recovered, err := host.RecoverBakes(ctx)
	if err != nil || len(recovered) != 1 {
		t.Fatalf("the bake was not kept while its images are given up on in the background: %v %v", recovered, err)
	}
	if waited := time.Since(start); waited > 2*time.Second {
		t.Fatalf("waited %s for images that never came", waited)
	}
}

// A Run host made from a template builds on the build cache and state its
// template's setup left on the copied disk. It used to key them by its own new
// cell id, found nothing and built every step cold.
func TestAHostMadeFromATemplateReadsTheTemplatesBuildCache(t *testing.T) {
	d, docker := bakeDriver(t)
	ctx := context.Background()
	setup := bakeWithData(t, d, docker, "claim-setup", "seed")
	if _, err := d.Bake(ctx, bakeSpec(setup)); err != nil {
		t.Fatal(err)
	}
	templateCache := d.envCacheDir(t.Context(), bakeOrg, bakeEnv, "api")
	templateKey := d.envKey(t.Context(), bakeOrg, bakeEnv)
	if err := d.Destroy(ctx, setup); err != nil {
		t.Fatal(err)
	}
	if err := d.Close(); err != nil {
		t.Fatal(err)
	}
	cfg := d.cfg
	cfg.CellID, cfg.BakeAdoptOrg = "cell-2", bakeOrg
	host, err := New(ctx, docker, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer host.Close()
	if got := host.envCacheDir(t.Context(), bakeOrg, bakeEnv, "api"); got != templateCache {
		t.Fatalf("build cache of the host: %s, the template's: %s", got, templateCache)
	}
	if got := host.envKey(t.Context(), bakeOrg, bakeEnv); got != templateKey {
		t.Fatalf("environment key of the host: %s, the template's: %s", got, templateKey)
	}
	// Another org on the same host never shares a key with the template's.
	if host.envKey(t.Context(), "other-org", bakeEnv) == templateKey {
		t.Fatal("another org got the template's key")
	}
}

// A host that adopts nothing keeps its own id.
func TestAHostThatAdoptsNothingKeysItsCacheByItsOwnCell(t *testing.T) {
	d, _ := bakeDriver(t)
	if got, want := d.envKey(t.Context(), bakeOrg, bakeEnv), buildstate.EnvKey(d.cfg.CellID, bakeOrg, bakeEnv); got != want {
		t.Fatalf("key %s, want %s", got, want)
	}
}

// A template build that starts from the environment's previous template runs on
// a host that adopted the previous catalog (its build cache and layers are
// found under the old owner's id). Its setup is still clean: it reads none of
// the previous seed, and once its own bake is acknowledged the previous
// generation, with its seeded volumes, is gone from the disk it saves.
func TestASetupOnAnAdoptedTemplateStartsItsDataFromScratchAndReplacesTheOldSeed(t *testing.T) {
	d, docker := bakeDriver(t)
	ctx := context.Background()
	old := bakeWithData(t, d, docker, "claim-setup", "previous seed")
	first, err := d.Bake(ctx, bakeSpec(old))
	if err != nil {
		t.Fatal(err)
	}
	if err := d.AcknowledgeBake(ctx, first.ImageID); err != nil {
		t.Fatal(err)
	}
	if err := d.Destroy(ctx, old); err != nil {
		t.Fatal(err)
	}
	if err := d.Close(); err != nil {
		t.Fatal(err)
	}
	cfg := d.cfg
	cfg.CellID, cfg.BakeAdoptOrg = "cell-2", bakeOrg
	host, err := New(ctx, docker, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer host.Close()
	if _, err := host.RecoverBakes(ctx); err != nil {
		t.Fatal(err)
	}
	if got, want := host.envKey(t.Context(), bakeOrg, bakeEnv), buildstate.EnvKey("cell-1", bakeOrg, bakeEnv); got != want {
		t.Fatalf("the adopted host keys the environment's cache by %s, the previous template's is %s", got, want)
	}

	// The new setup is a machine of its own flagged as a setup: even handed the
	// previous bake's id it copies none of the previous seed.
	ref := machine("claim-setup-2", bakeEnv)
	ref.ImageID = first.ImageID
	host.machineLocked(ref.MachineID).setup = true
	before := len(docker.copies)
	if n, err := host.restoreData(ctx, ref, ref.MachineID, []string{"pgdata"}); err != nil || n != 0 {
		t.Fatalf("the setup restored %d volumes from the previous template: %v", n, err)
	}
	if len(docker.copies) != before {
		t.Fatal("the setup read the previous template's seed")
	}

	// Its own seed is what the next bake keeps; the previous generation's seeded volume is removed.
	next := bakeWithData(t, host, docker, "claim-setup-3", "new seed")
	spec := bakeSpec(next)
	spec.CellID = "cell-2"
	second, err := host.Bake(ctx, spec)
	if err != nil {
		t.Fatal(err)
	}
	if err := host.AcknowledgeBake(ctx, second.ImageID); err != nil {
		t.Fatal(err)
	}
	vols := bakeVolumes(docker)
	if len(vols) != 1 || !strings.HasSuffix(vols[0], "=new seed") {
		t.Fatalf("seeded volumes left on the saved disk: %v", vols)
	}
}
