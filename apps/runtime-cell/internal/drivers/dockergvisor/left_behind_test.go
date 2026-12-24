package dockergvisor

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/dockercli"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver/drivertest"
)

// killedDocker is a daemon whose client is killed mid-call: the call answers
// nothing, and what it asked for is made anyway, when late says.
type killedDocker struct {
	*memDocker
	onRun, onConnect func()
	// answers holds a create's answer back once the container is there.
	answers chan struct{}
	late    []func()
}

var errKilled = errors.New("signal: killed")

func (k *killedDocker) RunHolder(ctx context.Context, h dockercli.HolderSpec) (dockercli.Container, error) {
	if k.onRun == nil {
		c, err := k.memDocker.RunHolder(ctx, h)
		if k.answers != nil && err == nil {
			<-k.answers
		}
		return c, err
	}
	k.onRun()
	k.onRun = nil
	k.late = append(k.late, func() { _, _ = k.memDocker.RunHolder(context.WithoutCancel(ctx), h) })
	return dockercli.Container{}, errKilled
}

func (k *killedDocker) NetworkConnect(ctx context.Context, network, container string) (string, error) {
	if k.onConnect == nil {
		return k.memDocker.NetworkConnect(ctx, network, container)
	}
	k.onConnect()
	k.onConnect = nil
	return "", errKilled
}

// As the real client: a command under a cancelled context never runs.
func (k *killedDocker) NetworkRemove(ctx context.Context, name string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	return k.memDocker.NetworkRemove(ctx, name)
}

func killedRig(t *testing.T) (*Driver, *killedDocker) {
	t.Helper()
	docker := &killedDocker{memDocker: newMemDocker()}
	docker.plant(dockercli.Container{ID: "cegress", Name: "kodus-egress", Networks: map[string]string{"kodus-cell": "10.9.0.2"}})
	d, err := New(context.Background(), docker, Config{CellID: "cell-1", HolderImage: "kodus/holder@sha256:abc", WorkDir: t.TempDir(), EgressContainer: "kodus-egress"})
	if err != nil {
		t.Fatal(err)
	}
	return d, docker
}

func takeClaim(t *testing.T, d *Driver) {
	t.Helper()
	n, err := d.PrepareClaim(context.Background(), driver.ClaimNetworkSpec{CellID: "cell-1", OrgID: "org-a", ClaimID: "claim-1"})
	if err != nil {
		t.Fatalf("the claim cannot come back to its host: %v", err)
	}
	if _, err := d.Create(context.Background(), drivertest.BaseSpec("cell-1", "claim-1", n)); err != nil {
		t.Fatalf("the claim cannot come back to its host: %v", err)
	}
}

// The hub cancels a claim it had no answer for in time and sends it again to
// the same host. Docker ends the cancelled create after its cleanup, however
// late: the container is there, on the claim's network.
func TestAClaimCancelledInItsCreateComesBackToTheHost(t *testing.T) {
	d, docker := killedRig(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	n, err := d.PrepareClaim(ctx, driver.ClaimNetworkSpec{CellID: "cell-1", OrgID: "org-a", ClaimID: "claim-1"})
	if err != nil {
		t.Fatal(err)
	}
	docker.onRun = cancel
	if _, err := d.Create(ctx, drivertest.BaseSpec("cell-1", "claim-1", n)); !errors.Is(err, errKilled) {
		t.Fatalf("err %v", err)
	}
	for _, made := range docker.late {
		made()
	}
	if err := d.ReleaseClaim(context.Background(), n); err == nil {
		t.Fatal("the network was free: the container came before the cleanup, not after")
	}
	takeClaim(t, d)
}

// The container may even come once the claim has its new network: Docker then
// refuses the new one's name.
func TestAContainerThatComesAfterTheClaimsReturnGivesItsNameBack(t *testing.T) {
	d, docker := killedRig(t)
	n, err := d.PrepareClaim(context.Background(), driver.ClaimNetworkSpec{CellID: "cell-1", OrgID: "org-a", ClaimID: "claim-1"})
	if err != nil {
		t.Fatal(err)
	}
	spec := drivertest.BaseSpec("cell-1", "claim-1", n)
	docker.plant(dockercli.Container{ID: "clate", Name: machineName(spec)})
	ref, err := d.Create(context.Background(), spec)
	if err != nil || ref.DriverRef == "clate" {
		t.Fatalf("ref %+v err %v", ref, err)
	}
}

// What the driver still holds is no leftover: a second acquire of a live claim
// is refused and takes nothing from it.
func TestALiveClaimIsNeverTakenForALeftover(t *testing.T) {
	d, docker := killedRig(t)
	takeClaim(t, d)
	n := driver.ClaimNetwork{WorkloadGroupID: networkName("claim-1"), ObserverGroupID: networkName("claim-1")}
	spec := drivertest.BaseSpec("cell-1", "claim-1", n)
	before := docker.containers[machineName(spec)].ID
	if _, err := d.PrepareClaim(context.Background(), driver.ClaimNetworkSpec{CellID: "cell-1", OrgID: "org-a", ClaimID: "claim-1"}); !dockercli.NameTaken(err) {
		t.Fatalf("prepared a live claim again: %v", err)
	}
	if _, err := d.Create(context.Background(), spec); err == nil {
		t.Fatal("created a live machine again")
	}
	if got := docker.containers[machineName(spec)].ID; got == "" || got != before {
		t.Fatalf("the live machine was %q, is %q", before, got)
	}
}

func TestAClaimCancelledAtItsNetworkComesBackToTheHost(t *testing.T) {
	d, docker := killedRig(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	docker.onConnect = cancel
	if _, err := d.PrepareClaim(ctx, driver.ClaimNetworkSpec{CellID: "cell-1", OrgID: "org-a", ClaimID: "claim-1"}); !errors.Is(err, errKilled) {
		t.Fatalf("err %v", err)
	}
	if len(docker.networks) != 0 {
		t.Fatalf("the cancelled claim's network stays: %v", docker.networks)
	}
	takeClaim(t, d)
}

// Two creates of one machine: the second waits for the first, whose container
// is in Docker before the driver knows it, and then leaves it alone.
func TestACreateNeverTakesAnothersContainerForALeftover(t *testing.T) {
	d, docker := killedRig(t)
	n, err := d.PrepareClaim(context.Background(), driver.ClaimNetworkSpec{CellID: "cell-1", OrgID: "org-a", ClaimID: "claim-1"})
	if err != nil {
		t.Fatal(err)
	}
	spec := drivertest.BaseSpec("cell-1", "claim-1", n)
	docker.answers = make(chan struct{})
	type made struct {
		ref driver.MachineRef
		err error
	}
	got := make(chan made, 2)
	create := func() {
		ref, err := d.Create(context.Background(), spec)
		got <- made{ref, err}
	}
	go create()
	inDocker := func() string {
		docker.mu.Lock()
		defer docker.mu.Unlock()
		return docker.containers[machineName(spec)].ID
	}
	late := time.After(5 * time.Second)
	for inDocker() == "" {
		select {
		case r := <-got:
			t.Fatalf("the first create ended before its container was there: %v", r.err)
		case <-late:
			t.Fatal("the first create made no container in 5 s")
		case <-time.After(time.Millisecond):
		}
	}
	first := inDocker()
	go create()
	time.Sleep(50 * time.Millisecond)
	if now := inDocker(); now != first {
		t.Fatalf("the container being made was %q, is %q", first, now)
	}
	close(docker.answers)
	a, b := <-got, <-got
	if (a.err == nil) == (b.err == nil) {
		t.Fatalf("one create makes the machine: %v, %v", a.err, b.err)
	}
	if now := inDocker(); now != first {
		t.Fatalf("the live container was %q, is %q", first, now)
	}
	ctx, cancel := context.WithCancel(context.Background())
	release, err := d.makeAlone(ctx, "x")
	if err != nil {
		t.Fatal(err)
	}
	cancel()
	if _, err := d.makeAlone(ctx, "x"); !errors.Is(err, context.Canceled) {
		t.Fatalf("a cancelled call waits on: %v", err)
	}
	release()
}
