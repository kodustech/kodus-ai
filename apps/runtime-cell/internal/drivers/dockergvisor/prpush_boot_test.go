package dockergvisor

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/dockercli"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver/drivertest"
)

// gatedDocker holds compose up until the test lets it end, and records
// whether each docker save ran at low priority.
type gatedDocker struct {
	*requestDocker
	entered chan struct{}
	release chan error
	smu     sync.Mutex
	saves   []bool
	// saveHold, when set, holds every docker save until it is closed; saving is told when one began.
	saveHold chan struct{}
	saving   chan struct{}
}

func (g *gatedDocker) ComposeUp(ctx context.Context, p dockercli.ComposeProject) error {
	close(g.entered)
	select {
	case err := <-g.release:
		return err
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (g *gatedDocker) SaveImage(ctx context.Context, ref, tarball string) error {
	g.smu.Lock()
	g.saves = append(g.saves, dockercli.LowPriority(ctx))
	g.smu.Unlock()
	if g.saveHold != nil {
		select {
		case g.saving <- struct{}{}:
		default:
		}
		<-g.saveHold
	}
	return g.requestDocker.SaveImage(ctx, ref, tarball)
}

func (g *gatedDocker) savedCount() int {
	g.smu.Lock()
	defer g.smu.Unlock()
	return len(g.saves)
}

// prSideUp starts the Up of a PR side that built one image and owns a push
// right, its compose up held by the test.
func prSideUp(t *testing.T) (g *gatedDocker, d *Driver, told chan driver.PRPush, upErr chan error) {
	t.Helper()
	f := newPRFixture(t)
	g = &gatedDocker{
		requestDocker: &requestDocker{memDocker: newMemDocker(), rendered: map[string]string{}, mounts: map[string][]string{}, killed: map[string][]string{}},
		entered:       make(chan struct{}), release: make(chan error, 1),
	}
	g.plant(dockercli.Container{ID: "cegress", Name: "kodus-egress", Networks: map[string]string{"kodus-cell": "10.9.0.2"}})
	d, err := New(context.Background(), g, Config{
		CellID: "cell-1", HolderImage: "kodus/holder@sha256:abc", WorkDir: t.TempDir(), EgressContainer: "kodus-egress",
		BuilderImage: "kodus-runtime-builder@sha256:abc",
	})
	if err != nil {
		t.Fatal(err)
	}
	recordChowns(d)
	net, err := d.PrepareClaim(context.Background(), driver.ClaimNetworkSpec{CellID: "cell-1", OrgID: "org-a", ClaimID: "pr-1"})
	if err != nil {
		t.Fatal(err)
	}
	s := drivertest.BaseSpec("cell-1", "pr-1", net)
	s.ExpiresAt, s.HardExpiresAt = time.Now().Add(10*time.Minute), time.Now().Add(time.Hour)
	ref, err := d.Create(context.Background(), s)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "web"), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(dir, "web", "Dockerfile"), []byte("FROM x\n"), 0o644)
	told = make(chan driver.PRPush, 2)
	upErr = make(chan error, 1)
	go func() {
		_, err := d.Up(context.Background(), driver.UpRequest{
			Ref: ref, Compose: []byte("services:\n  web:\n    build: ./web\n"), ProjectDir: dir,
			ImageStore: f.creds(true, time.Now().Add(time.Hour)), PRPushed: func(p driver.PRPush) { told <- p },
		})
		upErr <- err
	}()
	return g, d, told, upErr
}

// The PR image is pushed once the PR side's boot has ended, never while its
// app is still starting: the push reads and compresses the whole image and
// would starve the app on the same host.
func TestThePRImagePushStartsOnlyAfterTheBootIsHealthy(t *testing.T) {
	g, d, told, upErr := prSideUp(t)
	select {
	case <-g.entered:
	case err := <-upErr:
		t.Fatalf("the Up ended before compose up: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("compose up never started")
	}
	time.Sleep(300 * time.Millisecond)
	if n := g.savedCount(); n != 0 || len(told) != 0 {
		t.Fatalf("the push began during the boot: %d saves, %d answers", n, len(told))
	}
	g.release <- nil
	if err := <-upErr; err != nil {
		t.Fatal(err)
	}
	d.WaitRemotePushes()
	select {
	case p := <-told:
		if !p.OK {
			t.Fatalf("push %+v", p)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the push never ran after the boot")
	}
}

// A PR that did not come up still has a built image the suite can use: the
// push runs once the boot is over, whatever its result.
func TestThePRImagePushStillRunsWhenTheBootFails(t *testing.T) {
	g, d, told, upErr := prSideUp(t)
	<-g.entered
	if g.savedCount() != 0 {
		t.Fatal("the push began during the boot")
	}
	g.release <- errors.New("the app never became healthy")
	if err := <-upErr; err == nil {
		t.Fatal("the boot should have failed")
	}
	d.WaitRemotePushes()
	select {
	case p := <-told:
		if !p.OK {
			t.Fatalf("push %+v", p)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no push after a failed boot")
	}
}

// The push saves the image at low priority (nice and the idle I/O class), so
// it does not take the host from a running app.
func TestThePRImagePushSavesAtLowPriority(t *testing.T) {
	g, d, told, upErr := prSideUp(t)
	<-g.entered
	g.release <- nil
	if err := <-upErr; err != nil {
		t.Fatal(err)
	}
	d.WaitRemotePushes()
	<-told
	g.smu.Lock()
	defer g.smu.Unlock()
	if len(g.saves) != 1 || !g.saves[0] {
		t.Fatalf("docker save low-priority flags %v, want [true]", g.saves)
	}
}

// A release right after the boot waits for the push that is still reading the
// built image: the image is not removed under it, and the push succeeds.
func TestAReleaseRightAfterTheBootDoesNotBreakTheInFlightPush(t *testing.T) {
	g, d, told, upErr := prSideUp(t)
	g.saveHold, g.saving = make(chan struct{}), make(chan struct{}, 1)
	<-g.entered
	g.release <- nil
	if err := <-upErr; err != nil {
		t.Fatal(err)
	}
	select {
	case <-g.saving:
	case <-time.After(5 * time.Second):
		t.Fatal("the push never began")
	}
	ref := cellMachine("cell-1", "org-a", "pr-1")
	ref.MachineID = prSideRef(t, d)
	destroyed := make(chan error, 1)
	go func() { destroyed <- d.Destroy(context.Background(), ref) }()
	select {
	case <-destroyed:
		t.Fatal("the release ended while the push still read the image")
	case <-time.After(300 * time.Millisecond):
	}
	g.mu.Lock()
	kept := 0
	for _, ok := range g.images {
		if ok {
			kept++
		}
	}
	g.mu.Unlock()
	if kept == 0 {
		t.Fatal("the built image was removed under the push")
	}
	close(g.saveHold)
	if err := <-destroyed; err != nil {
		t.Fatal(err)
	}
	if p := <-told; !p.OK {
		t.Fatalf("push %+v", p)
	}
}

// prSideRef is the machine id of the only machine of d that has a PR use.
func prSideRef(t *testing.T, d *Driver) string {
	t.Helper()
	d.mu.Lock()
	defer d.mu.Unlock()
	for id, m := range d.machines {
		if m.output != nil && m.output.pr != nil {
			return id
		}
	}
	t.Fatal("no machine has a PR use")
	return ""
}
