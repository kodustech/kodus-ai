package dockergvisor

import (
	"context"
	"errors"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/dockercli"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver/drivertest"
)

// killedDocker is a daemon whose client is killed mid-call: the call answers
// nothing, and what it asked for is made anyway, when late says.
type killedDocker struct {
	*memDocker
	onRun, onConnect func()
	late             []func()
}

var errKilled = errors.New("signal: killed")

func (k *killedDocker) RunHolder(ctx context.Context, h dockercli.HolderSpec) (dockercli.Container, error) {
	if k.onRun == nil {
		return k.memDocker.RunHolder(ctx, h)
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
	if len(d.leftBehind) != 0 {
		t.Fatalf("still noted: %v", d.leftBehind)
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
