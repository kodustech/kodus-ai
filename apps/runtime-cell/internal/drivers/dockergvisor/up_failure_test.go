package dockergvisor

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/dockercli"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
)

// failingUpDocker is a compose project whose up fails or hangs, with the
// containers and logs a daemon would show for it.
type failingUpDocker struct {
	*limitsPathDocker
	upErr      error // returned by ComposeUp; nil: wait for the context
	progress   []string
	planted    []dockercli.Container
	logs       map[string]string
	logCalls   map[string]int
	logTails   map[string]int
	inspectErr error
}

func (f *failingUpDocker) ComposeUp(ctx context.Context, _ dockercli.ComposeProject) error {
	if sink := dockercli.OutputFrom(ctx); sink != nil {
		for _, l := range f.progress {
			sink(l)
		}
	}
	if f.upErr != nil {
		return f.upErr
	}
	<-ctx.Done()
	return ctx.Err()
}

func (f *failingUpDocker) IDs(ctx context.Context, fl dockercli.Filters) ([]string, error) {
	if len(fl["label"]) > 0 && strings.HasPrefix(fl["label"][0], "com.docker.compose.project=") {
		ids := []string{}
		for _, c := range f.planted {
			ids = append(ids, c.ID)
		}
		return ids, nil
	}
	return f.limitsPathDocker.IDs(ctx, fl)
}

func (f *failingUpDocker) Inspect(ctx context.Context, ids ...string) ([]dockercli.Container, error) {
	if f.inspectErr != nil {
		return nil, f.inspectErr
	}
	var out []dockercli.Container
	for _, id := range ids {
		for _, c := range f.planted {
			if c.ID == id {
				out = append(out, c)
			}
		}
	}
	if len(out) == len(ids) && len(out) > 0 {
		return out, nil
	}
	return f.limitsPathDocker.Inspect(ctx, ids...)
}

func (f *failingUpDocker) ComposeLogs(_ context.Context, _, service string, lines int) ([]byte, error) {
	if f.logTails == nil {
		f.logTails = map[string]int{}
	}
	f.logTails[service] = lines
	all := strings.Split(f.logs[service], "\n")
	if len(all) > lines {
		all = all[len(all)-lines:]
	}
	return []byte(strings.Join(all, "\n")), nil
}

func svc(name, status string, mod func(*dockercli.ContainerState)) dockercli.Container {
	c := dockercli.Container{ID: "id-" + name, Name: "p-" + name + "-1", Labels: map[string]string{"com.docker.compose.service": name}}
	c.State.Status = status
	if mod != nil {
		mod(&c.State)
	}
	return c
}

func numbered(prefix string, n int) string {
	lines := make([]string, n)
	for i := range lines {
		lines[i] = fmt.Sprintf("%s-%d", prefix, i)
	}
	return strings.Join(lines, "\n")
}

func bootFailing(t *testing.T, f *failingUpDocker, cancelAfter time.Duration) (error, time.Duration) {
	t.Helper()
	d, docker, _ := limitedPathsDriver(t)
	_, ref := makeLimitedClaim(t, d, "claim-up-failure")
	f.limitsPathDocker = docker
	d.d = f
	prev := upWatchEvery
	upWatchEvery = 10 * time.Millisecond
	t.Cleanup(func() { upWatchEvery = prev })
	ctx, cancel := context.WithTimeout(context.Background(), cancelAfter)
	defer cancel()
	start := time.Now()
	_, err := d.Up(ctx, driver.UpRequest{Ref: ref, Compose: []byte("services:\n  app:\n    image: x\n"), ProjectDir: recipeDir(t, "")})
	return err, time.Since(start)
}

// A compose up that fails says why the service that never got healthy did
// not: its state, its last health checks and the tail of its log, the
// compose progress lines last.
func TestFailedComposeUpCarriesTheUnhealthyServicesState(t *testing.T) {
	f := &failingUpDocker{
		upErr:    errors.New("docker compose up: exit status 1: container p-app-1 is unhealthy"),
		progress: []string{" Container p-app-1  Starting", " Container p-app-1  Waiting"},
		planted: []dockercli.Container{
			svc("db", "running", func(s *dockercli.ContainerState) { s.Health = "healthy" }),
			svc("app", "running", func(s *dockercli.ContainerState) {
				s.Health, s.RestartCount = "unhealthy", 2
				s.HealthLog = []string{"h-1", "h-2", "h-3", "h-4 " + strings.Repeat("x", 2000)}
			}),
		},
		logs: map[string]string{"app": numbered("emu", 200) + "\ntoken ghp_" + strings.Repeat("a", 36), "db": "db-line"},
	}
	err, _ := bootFailing(t, f, 5*time.Second)
	if err == nil {
		t.Fatal("up did not fail")
	}
	if errors.Is(err, driver.ErrServiceExited) || errors.Is(err, driver.ErrServiceOOM) {
		t.Fatalf("an unhealthy service is not an exit: %v", err)
	}
	msg := err.Error()
	for _, want := range []string{"app", "unhealthy", "restarts=2", "h-4", "h-3", "h-2", "emu-199", "emu-121", "is unhealthy"} {
		if !strings.Contains(msg, want) {
			t.Fatalf("%q missing from:\n%s", want, msg)
		}
	}
	for _, not := range []string{"h-1", "emu-119", "db-line", "ghp_" + strings.Repeat("a", 36), strings.Repeat("x", 1000)} {
		if strings.Contains(msg, not) {
			t.Fatalf("%q must not be in the failure:\n%s", not[:min(len(not), 12)], msg)
		}
	}
	if f.logTails["app"] != 80 || f.logTails["db"] != 0 {
		t.Fatalf("log tails asked = %v", f.logTails)
	}
	if strings.Index(msg, "emu-199") > strings.Index(msg, "is unhealthy") {
		t.Fatalf("the compose progress must come last:\n%s", msg)
	}
	if len(msg) > maxUpFailureBytes+2048 {
		t.Fatalf("failure of %d bytes is past its bound", len(msg))
	}
}

// A service that exited stops the wait at once.
func TestComposeUpFailsAtOnceWhenAServiceExited(t *testing.T) {
	f := &failingUpDocker{
		progress: []string{" Container p-app-1  Waiting"},
		planted:  []dockercli.Container{svc("app", "exited", func(s *dockercli.ContainerState) { s.ExitCode = 3 })},
		logs:     map[string]string{"app": "boom: missing config"},
	}
	err, took := bootFailing(t, f, 30*time.Second)
	if !errors.Is(err, driver.ErrServiceExited) || errors.Is(err, driver.ErrServiceOOM) {
		t.Fatalf("err = %v", err)
	}
	if took > 10*time.Second {
		t.Fatalf("waited %s for a container that had exited", took)
	}
	for _, want := range []string{"app", "exited", "exit=3", "boom: missing config"} {
		if !strings.Contains(err.Error(), want) {
			t.Fatalf("%q missing from:\n%s", want, err)
		}
	}
}

func TestComposeUpFailsAtOnceWhenAServiceWasOOMKilled(t *testing.T) {
	f := &failingUpDocker{planted: []dockercli.Container{svc("app", "exited", func(s *dockercli.ContainerState) { s.ExitCode, s.OOMKilled = 137, true })}}
	err, took := bootFailing(t, f, 30*time.Second)
	if !errors.Is(err, driver.ErrServiceOOM) || errors.Is(err, driver.ErrServiceExited) || !strings.Contains(err.Error(), "oom=true") {
		t.Fatalf("err = %v", err)
	}
	if took > 10*time.Second {
		t.Fatalf("waited %s", took)
	}
}

// Restarting containers, containers that exited 0 (a finished job) and
// healthy ones are no reason to stop the wait.
func TestComposeUpKeepsWaitingForRestartingAndFinishedServices(t *testing.T) {
	f := &failingUpDocker{planted: []dockercli.Container{
		svc("job", "exited", nil),
		svc("api", "restarting", func(s *dockercli.ContainerState) { s.Restarting, s.ExitCode = true, 1 }),
	}}
	err, took := bootFailing(t, f, 300*time.Millisecond)
	if errors.Is(err, driver.ErrServiceExited) || errors.Is(err, driver.ErrServiceOOM) {
		t.Fatalf("stopped the wait: %v", err)
	}
	if err == nil || took < 250*time.Millisecond {
		t.Fatalf("err=%v took=%s", err, took)
	}
}

// Neither a container an earlier try left exited (compose recreates it) nor a running one that still carries
// the OOM flag of a run before its restart stops the wait: only a container this up started that stopped.
func TestComposeUpIgnoresAnEarlierTrysContainerAndARunningOneWithAnOldOOMFlag(t *testing.T) {
	old := svc("seed", "exited", func(s *dockercli.ContainerState) { s.ExitCode = 1 })
	old.StartedAt = time.Now().Add(-10 * time.Minute)
	f := &failingUpDocker{planted: []dockercli.Container{
		old,
		svc("app", "running", func(s *dockercli.ContainerState) { s.OOMKilled = true }),
	}}
	err, took := bootFailing(t, f, 300*time.Millisecond)
	if errors.Is(err, driver.ErrServiceExited) || errors.Is(err, driver.ErrServiceOOM) {
		t.Fatalf("stopped the wait: %v", err)
	}
	if err == nil || took < 250*time.Millisecond {
		t.Fatalf("err=%v took=%s", err, took)
	}
}
