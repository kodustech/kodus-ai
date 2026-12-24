package dockergvisor

import (
	"context"
	"errors"
	"slices"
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
	// unreadable is what Docker answers to a look at a container or network.
	unreadable error
	// refused runs as Docker refuses a create.
	refused func()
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
		if k.refused != nil && err != nil {
			k.refused()
			k.refused = nil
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

// NetworkCreate stamps the network, as the daemon does.
func (k *killedDocker) NetworkCreate(ctx context.Context, n dockercli.NetworkSpec) error {
	err := k.memDocker.NetworkCreate(ctx, n)
	if err == nil {
		k.mu.Lock()
		if k.networkCreated == nil {
			k.networkCreated = map[string]time.Time{}
		}
		k.networkCreated[n.Name] = time.Now()
		k.mu.Unlock()
	}
	return err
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
	docker.plant(dockercli.Container{ID: "clate", Name: machineName(spec), StartedAt: time.Now(), Labels: map[string]string{"kodus.cell": "cell-1", "kodus.claim": "claim-1"}})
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

// started gives the claim's running container the time the daemon would.
func (k *killedDocker) started(name string, at time.Time) string {
	k.mu.Lock()
	defer k.mu.Unlock()
	c := k.containers[name]
	c.StartedAt = at
	k.containers[name] = c
	return c.ID
}

func (k *killedDocker) id(name string) string {
	k.mu.Lock()
	defer k.mu.Unlock()
	return k.containers[name].ID
}

// The retry of a claim that is up, cancelled in its turn: Docker refuses the
// name, or its client is killed before it can. The first try's machine stays.
func TestACancelledRetryLeavesTheRunningMachine(t *testing.T) {
	d, docker := killedRig(t)
	takeClaim(t, d)
	n := driver.ClaimNetwork{WorkloadGroupID: networkName("claim-1"), ObserverGroupID: networkName("claim-1")}
	spec := drivertest.BaseSpec("cell-1", "claim-1", n)
	first := docker.started(machineName(spec), time.Now())
	for _, onRun := range []bool{false, true} {
		ctx, cancel := context.WithCancel(context.Background())
		if onRun {
			docker.onRun = cancel
		} else {
			docker.refused = cancel
		}
		if _, err := d.Create(ctx, spec); err == nil {
			t.Fatal("created a live machine again")
		}
		cancel()
		if got := docker.id(machineName(spec)); got != first {
			t.Fatalf("the running machine was %q, is %q (client killed: %v)", first, got, onRun)
		}
	}
}

// A cell that restarted knows none of its claims. A claim sent again then finds
// its own network and machine up: they are not what a cancelled try left.
func TestAClaimFromBeforeARestartIsNotALeftover(t *testing.T) {
	before, docker := killedRig(t)
	takeClaim(t, before)
	n := driver.ClaimNetwork{WorkloadGroupID: networkName("claim-1"), ObserverGroupID: networkName("claim-1")}
	spec := drivertest.BaseSpec("cell-1", "claim-1", n)
	first := docker.started(machineName(spec), time.Now())
	d, err := New(context.Background(), docker, Config{CellID: "cell-1", HolderImage: "kodus/holder@sha256:abc", WorkDir: before.cfg.WorkDir, EgressContainer: "kodus-egress"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := d.PrepareClaim(context.Background(), driver.ClaimNetworkSpec{CellID: "cell-1", OrgID: "org-a", ClaimID: "claim-1"}); !dockercli.NameTaken(err) {
		t.Fatalf("prepared over a running claim: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	for _, c := range []context.Context{context.Background(), ctx} {
		if c != ctx {
			docker.onRun = nil
		} else {
			docker.onRun = cancel
		}
		if _, err := d.Create(c, spec); !dockercli.NameTaken(err) && !errors.Is(err, errKilled) {
			t.Fatalf("created over a running claim: %v", err)
		}
		if got := docker.id(machineName(spec)); got != first {
			t.Fatalf("the claim's machine was %q, is %q", first, got)
		}
	}
	if _, ok := docker.networks[n.WorkloadGroupID]; !ok {
		t.Fatal("the running claim lost its network")
	}
}

func (k *killedDocker) Inspect(ctx context.Context, ids ...string) ([]dockercli.Container, error) {
	if k.unreadable != nil {
		return nil, k.unreadable
	}
	return k.memDocker.Inspect(ctx, ids...)
}

func (k *killedDocker) NetworksLabelled(ctx context.Context, labels map[string]string) ([]dockercli.Network, error) {
	if k.unreadable != nil {
		return nil, k.unreadable
	}
	return k.memDocker.NetworksLabelled(ctx, labels)
}

// Docker that cannot say whose the name is: nothing is removed, and the claim's
// failure carries both the conflict and why it was not settled.
func TestANameWhoseOwnerIsUnknownIsLeftAndSaid(t *testing.T) {
	before, docker := killedRig(t)
	takeClaim(t, before)
	d, err := New(context.Background(), docker, Config{CellID: "cell-1", HolderImage: "kodus/holder@sha256:abc", WorkDir: before.cfg.WorkDir, EgressContainer: "kodus-egress"})
	if err != nil {
		t.Fatal(err)
	}
	n := driver.ClaimNetwork{WorkloadGroupID: networkName("claim-1"), ObserverGroupID: networkName("claim-1")}
	spec := drivertest.BaseSpec("cell-1", "claim-1", n)
	first := docker.id(machineName(spec))
	docker.unreadable = errors.New("daemon busy")
	_, nerr := d.PrepareClaim(context.Background(), driver.ClaimNetworkSpec{CellID: "cell-1", OrgID: "org-a", ClaimID: "claim-1"})
	_, merr := d.Create(context.Background(), spec)
	for _, err := range []error{nerr, merr} {
		if !dockercli.NameTaken(err) || !errors.Is(err, docker.unreadable) {
			t.Fatalf("err %v", err)
		}
	}
	if got := docker.id(machineName(spec)); got != first {
		t.Fatalf("the machine was %q, is %q", first, got)
	}
}

// The claim's release failed with its machine still on the network: the driver
// forgot the network and holds the machine. The claim sent again takes neither.
func TestAHeldMachineKeepsTheNetworkItsFailedReleaseForgot(t *testing.T) {
	d, docker := killedRig(t)
	takeClaim(t, d)
	n := driver.ClaimNetwork{WorkloadGroupID: networkName("claim-1"), ObserverGroupID: networkName("claim-1")}
	name := machineName(drivertest.BaseSpec("cell-1", "claim-1", n))
	first := docker.started(name, time.Now())
	if err := d.ReleaseClaim(context.Background(), n); err == nil {
		t.Fatal("released a network with a machine on it")
	}
	if _, err := d.PrepareClaim(context.Background(), driver.ClaimNetworkSpec{CellID: "cell-1", OrgID: "org-a", ClaimID: "claim-1"}); !dockercli.NameTaken(err) {
		t.Fatalf("prepared over a held machine: %v", err)
	}
	if got := docker.id(name); got != first {
		t.Fatalf("the held machine was %q, is %q", first, got)
	}
	if _, ok := docker.networks[n.WorkloadGroupID]; !ok {
		t.Fatal("the held machine lost its network")
	}
	// Once it is destroyed, the claim can come back.
	if err := d.Destroy(context.Background(), driver.MachineRef{MachineID: name}); err != nil {
		t.Fatal(err)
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

// goneStates records what the build state was told of.
type goneStates struct {
	noStates
	made, gone, several []string
	dropped             int
}

func (g *goneStates) MachineBuildsSeveral(machine string) { g.several = append(g.several, machine) }
func (g *goneStates) DropParked() error                   { g.dropped++; return nil }

func (g *goneStates) MachineMade(machine string) { g.made = append(g.made, machine) }

func (g *goneStates) MachineGone(machine string) { g.gone = append(g.gone, machine) }

// The build state hears of a machine when it is there, and of its end: without
// the first, a build's cleanup would run as the claim's app starts.
func TestTheBuildStateHearsOfAMachinesLife(t *testing.T) {
	d, _ := killedRig(t)
	states := &goneStates{}
	d.states = states
	n, err := d.PrepareClaim(context.Background(), driver.ClaimNetworkSpec{CellID: "cell-1", OrgID: "org-a", ClaimID: "claim-1"})
	if err != nil {
		t.Fatal(err)
	}
	ref, err := d.Create(context.Background(), drivertest.BaseSpec("cell-1", "claim-1", n))
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(states.made, []string{ref.MachineID}) || len(states.gone) != 0 {
		t.Fatalf("after the create: made %v, gone %v", states.made, states.gone)
	}
	if err := d.Destroy(context.Background(), ref); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(states.gone, []string{ref.MachineID}) {
		t.Fatalf("after the destroy: gone %v", states.gone)
	}
}

// A destroy that Docker does not answer still lets the machine's build work go:
// nothing else would, once the sweep has taken the machine.
func TestADestroyThatFailsEarlyLetsTheBuildWorkGo(t *testing.T) {
	r := &recorder{answers: map[string]string{"info": `{"runsc":{}}`}}
	down := false
	d, err := New(context.Background(), dockercli.CLI{Run: func(ctx context.Context, stdin []byte, bin string, args ...string) ([]byte, error) {
		if down {
			return nil, errors.New("Cannot connect to the Docker daemon")
		}
		return r.run(ctx, stdin, bin, args...)
	}}, Config{CellID: "cell-1", HolderImage: "kodus/holder@sha256:abc", WorkDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	states := &goneStates{}
	d.states, down = states, true
	name := machineName(spec())
	if err := d.Destroy(context.Background(), driver.MachineRef{MachineID: name}); err == nil {
		t.Fatal("destroyed with Docker down")
	}
	if len(states.gone) != 1 || states.gone[0] != name {
		t.Fatalf("gone %v", states.gone)
	}
}
