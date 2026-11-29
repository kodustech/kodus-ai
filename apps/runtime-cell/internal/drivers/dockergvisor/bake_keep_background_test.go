package dockergvisor

import (
	"context"
	"errors"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/bakecatalog"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/compose/sandbox"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/dockercli"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
)

// gatedLoad holds every docker load until open is closed, as the 8.7 GB kept
// bake tarball held a host made from a template for ~2 minutes; failLoad makes
// the load fail instead.
type gatedLoad struct {
	*memDocker
	open     chan struct{}
	failLoad bool
	mu       sync.Mutex
	started  int
}

func (g *gatedLoad) LoadImage(ctx context.Context, l dockercli.ImageLoad) error {
	g.mu.Lock()
	g.started++
	g.mu.Unlock()
	kept := strings.Contains(l.Tarball, "/images/")
	if kept {
		select {
		case <-g.open:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	if g.failLoad && kept {
		return errors.New("docker load: unexpected EOF")
	}
	return g.memDocker.LoadImage(ctx, l)
}

func (g *gatedLoad) loadsStarted() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.started
}

// keptHost is a host made from a template whose bake image Docker lacks and
// whose tarball is kept: the cell is up (RecoverBakes returned), the image is
// loading behind the gate.
type keptHost struct {
	host   *Driver
	gate   *gatedLoad
	pin    driver.MachineRef
	build  sandbox.Build
	images []string
}

func newKeptHost(t *testing.T, failLoad bool) *keptHost {
	t.Helper()
	d, docker := bakeDriver(t)
	ctx := context.Background()
	build := sandbox.Build{Service: "api", Context: project(t), Dockerfile: "Dockerfile"}
	setup := machine("claim-setup", bakeEnv)
	boot(t, d, setup, build)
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
	var refs []string
	for _, ref := range g.Images {
		delete(docker.images, ref)
		refs = append(refs, ref)
	}
	docker.mu.Unlock()
	gate := &gatedLoad{memDocker: docker, open: make(chan struct{}), failLoad: failLoad}
	cfg := d.cfg
	cfg.CellID, cfg.BakeAdoptOrg = "cell-2", bakeOrg
	host, err := New(ctx, gate, cfg)
	if err != nil {
		t.Fatal(err)
	}
	host.dirs = d.dirs
	t.Cleanup(func() {
		select {
		case <-gate.open:
		default:
			close(gate.open)
		}
		_ = host.Close()
	})
	h := host.hooksForTest()
	h.adoptPollEvery, h.adoptWait, h.keptWait = 5*time.Millisecond, 100*time.Millisecond, 5*time.Second
	pin := machine("claim-run", bakeEnv)
	pin.ImageID = image.ImageID
	return &keptHost{host: host, gate: gate, pin: pin, build: build, images: refs}
}

func (k *keptHost) recoverWithin(t *testing.T, bound time.Duration) []driver.RecoveredBake {
	t.Helper()
	type result struct {
		out []driver.RecoveredBake
		err error
	}
	done := make(chan result, 1)
	go func() {
		out, err := k.host.RecoverBakes(context.Background())
		done <- result{out, err}
	}()
	select {
	case r := <-done:
		if r.err != nil {
			t.Fatal(r.err)
		}
		return r.out
	case <-time.After(bound):
		t.Fatal("the cell did not finish its start while the kept images were loading")
		return nil
	}
}

func (k *keptHost) present(t *testing.T) bool {
	t.Helper()
	for _, ref := range k.images {
		have, _ := k.gate.ImageRefs(context.Background(), ref[:strings.LastIndex(ref, ":")])
		if !slices.Contains(have, ref) {
			return false
		}
	}
	return true
}

// the cell connects before the kept images are loaded
func TestTheCellConnectsBeforeTheKeptImagesAreLoaded(t *testing.T) {
	k := newKeptHost(t, false)
	recovered := k.recoverWithin(t, 3*time.Second)
	if len(recovered) != 1 || recovered[0].ImageID != k.pin.ImageID {
		t.Fatalf("the template's bake was not kept while its image loads: %v", recovered)
	}
	if k.present(t) {
		t.Fatal("the image was loaded before the gate opened: the test proves nothing")
	}
	close(k.gate.open)
	deadline := time.Now().Add(5 * time.Second)
	for !k.present(t) && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if !k.present(t) {
		t.Fatal("the kept image was never loaded in the background")
	}
}

// a claim that needs a kept bake image waits for its load
func TestAClaimThatNeedsAKeptBakeImageWaitsForItsLoad(t *testing.T) {
	k := newKeptHost(t, false)
	k.recoverWithin(t, 3*time.Second)
	builds := len(k.gate.builds)
	type result struct {
		built map[string]string
		err   error
	}
	done := make(chan result, 1)
	go func() {
		built, _, err := k.host.build(context.Background(), k.pin, []sandbox.Build{k.build}, "net", "resolv", bakeSubnet, nil, nil)
		done <- result{built, err}
	}()
	select {
	case r := <-done:
		t.Fatalf("the claim went on before its bake image was loaded: %v", r.err)
	case <-time.After(100 * time.Millisecond):
	}
	close(k.gate.open)
	select {
	case r := <-done:
		if r.err != nil {
			t.Fatalf("the claim failed after the image loaded: %v", r.err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the claim did not go on once its image was loaded")
	}
	if len(k.gate.builds) != builds {
		t.Fatal("the claim built the image instead of starting from the bake")
	}
}

// a claim whose kept image failed to load builds instead of booting from the bake
func TestAClaimWhoseKeptImageFailedToLoadBuildsInsteadOfBootingFromTheBake(t *testing.T) {
	k := newKeptHost(t, true)
	k.recoverWithin(t, 3*time.Second)
	close(k.gate.open)
	builds := len(k.gate.builds)
	done := make(chan error, 1)
	go func() {
		_, _, err := k.host.build(context.Background(), k.pin, []sandbox.Build{k.build}, "net", "resolv", bakeSubnet, nil, nil)
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("the claim failed instead of building: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the claim never went on after the load failed")
	}
	if len(k.gate.builds) != builds+1 {
		t.Fatalf("builds %d, want %d: the claim did not build its image", len(k.gate.builds), builds+1)
	}
	if k.present(t) {
		t.Fatal("the failed image is present: the test proves nothing")
	}
}

// a load still running at the bound is not a boot from the bake
func TestAClaimDoesNotBootFromABakeImageStillLoadingAtTheBound(t *testing.T) {
	k := newKeptHost(t, false)
	k.recoverWithin(t, 3*time.Second)
	k.host.hooksForTest().keptWait = 30 * time.Millisecond
	_, _, err := k.host.build(context.Background(), k.pin, []sandbox.Build{k.build}, "net", "resolv", bakeSubnet, nil, nil)
	if !errors.Is(err, ErrBakeDataUnavailable) {
		t.Fatalf("a claim past the wait for a loading image: %v", err)
	}
}

func keptDone(d *Driver, ref string) (done, failed bool) {
	l := d.kept.get(ref)
	if l == nil {
		return false, false
	}
	select {
	case <-l.done:
		return true, l.failed
	default:
		return false, false
	}
}

// an image that never comes does not delay another image whose tarball loads
func TestAnImageThatNeverComesDoesNotDelayAnotherImageWhoseTarballLoads(t *testing.T) {
	k := newKeptHost(t, false)
	h := k.host.hooksForTest()
	h.adoptPollEvery, h.adoptWait = 5*time.Millisecond, 600*time.Millisecond
	close(k.gate.open)
	real := k.images[0]
	repo := real[:strings.LastIndex(real, ":")]
	missing := repo + ":0-no-tarball" // sorts before the real image
	k.host.startKeptLoads(map[string][]string{repo: {missing, real}})
	deadline := time.Now().Add(300 * time.Millisecond) // well under adoptWait
	for time.Now().Before(deadline) {
		if done, _ := keptDone(k.host, real); done {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if done, failed := keptDone(k.host, real); !done || failed {
		t.Fatalf("the image with a tarball waited for the one that never comes: done=%v failed=%v", done, failed)
	}
	if k.host.keptUnready(missing) == false {
		t.Fatal("the image that never comes was ready")
	}
}

// several images that never come are all given up after one shared wait, and
// their claims build
func TestSeveralImagesThatNeverComeAreAllGivenUpAfterOneSharedWait(t *testing.T) {
	k := newKeptHost(t, false)
	h := k.host.hooksForTest()
	h.adoptPollEvery, h.adoptWait = 5*time.Millisecond, 200*time.Millisecond
	repo := "kodus-runtime/never"
	refs := []string{repo + ":a", repo + ":b", repo + ":c", repo + ":d"}
	images := map[string]string{}
	for _, r := range refs {
		images[r] = r
	}
	k.host.startKeptLoads(map[string][]string{repo: refs})
	start := time.Now()
	err := k.host.awaitKeptImages(context.Background(), bakecatalog.Generation{Images: images})
	if err != nil {
		t.Fatalf("a claim failed instead of building: %v", err)
	}
	if took := time.Since(start); took > 450*time.Millisecond {
		t.Fatalf("giving up on 4 images took %v: the waits add up instead of sharing one", took)
	}
	for _, r := range refs {
		if !k.host.keptFailed(r) {
			t.Fatalf("%s not given up on: its claim would not build", r)
		}
	}
}
