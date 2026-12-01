package dockergvisor

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/dockercli"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
)

// stagedUpDocker is a compose up that ends once its services have turned
// healthy one after the other, as the watch sees them.
type stagedUpDocker struct {
	failingUpDocker
	mu sync.Mutex
}

func (f *stagedUpDocker) set(stage int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	healthy := func(h bool) func(*dockercli.ContainerState) {
		return func(s *dockercli.ContainerState) {
			s.Health = "starting"
			if h {
				s.Health = "healthy"
			}
		}
	}
	f.planted = []dockercli.Container{
		svc("db", "running", healthy(stage >= 1)),
		svc("Weird name; rm -rf /", "running", healthy(stage >= 2)),
		svc("nocheck", "running", nil),
	}
}

func (f *stagedUpDocker) ComposeUp(_ context.Context, _ dockercli.ComposeProject) error {
	for stage := 1; stage <= 2; stage++ {
		time.Sleep(60 * time.Millisecond)
		f.set(stage)
	}
	time.Sleep(60 * time.Millisecond)
	return nil
}

func (f *stagedUpDocker) IDs(ctx context.Context, fl dockercli.Filters) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.failingUpDocker.IDs(ctx, fl)
}

func (f *stagedUpDocker) Inspect(ctx context.Context, ids ...string) ([]dockercli.Container, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.failingUpDocker.Inspect(ctx, ids...)
}

// Each service with a healthcheck is a phase of its own once healthy, named
// from its compose service name reduced to a safe charset; one with no
// healthcheck is not.
func TestUpNamesEachServiceWhenItTurnsHealthy(t *testing.T) {
	d, docker, _ := limitedPathsDriver(t)
	_, ref := makeLimitedClaim(t, d, "claim-up-services")
	f := &stagedUpDocker{failingUpDocker: failingUpDocker{limitsPathDocker: docker}}
	f.set(0)
	d.d = f
	prev := upWatchEvery
	upWatchEvery = 10 * time.Millisecond
	t.Cleanup(func() { upWatchEvery = prev })
	if _, err := d.Up(context.Background(), driver.UpRequest{Ref: ref, Compose: []byte("services:\n  app:\n    image: x\n"), ProjectDir: recipeDir(t, "")}); err != nil {
		t.Fatal(err)
	}
	phases, ok := d.BootPhases(ref.Tags[driver.TagClaim])
	if !ok {
		t.Fatal("no phases kept")
	}
	wantTimed(t, phases, "service db healthy", "service weirdnamerm-rf healthy")
	if _, ok := timedPhase(phases, "service nocheck healthy"); ok {
		t.Fatalf("a service with no healthcheck has no healthy phase: %+v", phases)
	}
	for _, p := range phases {
		if driver.IsServicePhase(p.Name) && !safeServicePhase(p.Name) {
			t.Fatalf("phase name %q is not in the safe charset", p.Name)
		}
	}
}

func safeServicePhase(name string) bool {
	for _, r := range name[len("service ") : len(name)-len(" healthy")] {
		if !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '.' || r == '-' || r == '_') {
			return false
		}
	}
	return true
}

// Only the slowest services are named, and a name is bounded.
func TestServicePhasesAreBounded(t *testing.T) {
	b := &projectBoot{d: &Driver{clock: ticking()}, upAt: time.Date(2026, 11, 22, 11, 59, 0, 0, time.UTC)}
	var cs []dockercli.Container
	for i := 0; i < maxServicesWatched+6; i++ {
		cs = append(cs, svc("s"+string(rune('a'+i%26))+string(rune('a'+i/26)), "running", func(s *dockercli.ContainerState) { s.Health = "healthy" }))
	}
	b.observeServices(cs)
	if got := len(b.healthy); got != maxServicesWatched {
		t.Fatalf("watched %d services, want %d", got, maxServicesWatched)
	}
	if got := len(b.servicePhases()); got != maxServicePhases {
		t.Fatalf("named %d services, want %d", got, maxServicePhases)
	}
	if n := safeServiceName("A-very-long-name-that-goes-on-and-on-and-on-and-on-forever"); len(n) != 40 {
		t.Fatalf("name %q is %d long", n, len(n))
	}
}
