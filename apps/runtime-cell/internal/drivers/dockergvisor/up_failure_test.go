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
	windowErr error
	*limitsPathDocker
	upErr      error // returned by ComposeUp; nil: wait for the context
	progress   []string
	planted    []dockercli.Container
	logs       map[string]string
	logTails   map[string]int
	inspectErr error
	redact     func(string) string // driver.UpRequest.Redact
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

func bootFailing(t *testing.T, f *failingUpDocker, cancelAfter time.Duration) (time.Duration, error) {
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
	_, err := d.Up(ctx, driver.UpRequest{Ref: ref, Compose: []byte("services:\n  app:\n    image: x\n"), ProjectDir: recipeDir(t, ""), Redact: f.redact})
	return time.Since(start), err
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
	_, err := bootFailing(t, f, 5*time.Second)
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
	if f.logTails["app"] != upFailureReadLines || f.logTails["db"] != 0 {
		t.Fatalf("log tails asked = %v", f.logTails)
	}
	if strings.Index(msg, "emu-199") > strings.Index(msg, "is unhealthy") {
		t.Fatalf("the compose progress must come last:\n%s", msg)
	}
	if len(msg) > maxUpFailureBytes+2048 {
		t.Fatalf("failure of %d bytes is past its bound", len(msg))
	}
}

// An app that crashed at boot says why: its first exception line is kept
// above the tail of its stack (dev 2026-12-16: the blocker showed only the
// frames of a webpack stack, not its Error: line).
func TestFailedComposeUpKeepsTheAppsFirstExceptionLine(t *testing.T) {
	frames := make([]string, 150)
	for i := range frames {
		frames[i] = fmt.Sprintf("    at Module._compile (/app/node_modules/webpack/lib/m%d.js:1:1)", i)
	}
	f := &failingUpDocker{
		planted: []dockercli.Container{svc("app", "exited", func(s *dockercli.ContainerState) { s.ExitCode = 1 })},
		logs:    map[string]string{"app": "> webpack --mode production\nError: Cannot find module './config'\n" + strings.Join(frames, "\n")},
	}
	_, err := bootFailing(t, f, 30*time.Second)
	if !errors.Is(err, driver.ErrServiceExited) {
		t.Fatalf("err = %v", err)
	}
	msg := err.Error()
	exc, last := strings.Index(msg, "Error: Cannot find module './config'"), strings.Index(msg, "m149.js")
	if exc < 0 || last < 0 || exc > last {
		t.Fatalf("the exception line must come before the tail:\n%s", msg)
	}
	if strings.Contains(msg, "m60.js") {
		t.Fatalf("the tail is bounded to %d lines:\n%s", upFailureLogLines, msg)
	}
}

// A service that exited stops the wait at once.
func TestComposeUpFailsAtOnceWhenAServiceExited(t *testing.T) {
	f := &failingUpDocker{
		progress: []string{" Container p-app-1  Waiting"},
		planted:  []dockercli.Container{svc("app", "exited", func(s *dockercli.ContainerState) { s.ExitCode = 3 })},
		logs:     map[string]string{"app": "boom: missing config"},
	}
	took, err := bootFailing(t, f, 30*time.Second)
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
	took, err := bootFailing(t, f, 30*time.Second)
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
	took, err := bootFailing(t, f, 300*time.Millisecond)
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
	took, err := bootFailing(t, f, 300*time.Millisecond)
	if errors.Is(err, driver.ErrServiceExited) || errors.Is(err, driver.ErrServiceOOM) {
		t.Fatalf("stopped the wait: %v", err)
	}
	if err == nil || took < 250*time.Millisecond {
		t.Fatalf("err=%v took=%s", err, took)
	}
}

// ComposeLogsWindow is what a service that restarted logged before its last start.
func (f *failingUpDocker) ComposeLogsWindow(_ context.Context, _, service string, since, until time.Time, _ int) ([]byte, error) {
	if !until.After(since) {
		return nil, errors.New("an empty window")
	}
	if f.windowErr != nil {
		return nil, f.windowErr
	}
	return []byte(f.logs[service+" before"]), nil
}

// A database that died in its first init restarts without its users and only then fails its checks: the failure carries
// what it said before the restart, not only the refusals after it.
func TestFailedComposeUpKeepsWhatAServiceSaidBeforeItsRestart(t *testing.T) {
	db := svc("db", "running", func(s *dockercli.ContainerState) { s.Health, s.RestartCount = "unhealthy", 1 })
	db.StartedAt = time.Now()
	f := &failingUpDocker{
		upErr:   errors.New("docker compose up: exit status 1: container p-db-1 is unhealthy"),
		planted: []dockercli.Container{db},
		logs:    map[string]string{"db": numbered("refused", 500), "db before": "init: creating users\ninit: killed by signal 9"},
	}
	_, err := bootFailing(t, f, 5*time.Second)
	if err == nil || !strings.Contains(err.Error(), "before its last restart: init: killed by signal 9") {
		t.Fatalf("the first death is missing: %v", err)
	}
	f.windowErr = errors.New("synthetic-canary")
	_, err = bootFailing(t, f, 5*time.Second)
	if err == nil || !strings.Contains(err.Error(), "before its last restart: unavailable") || strings.Contains(err.Error(), "synthetic-canary") {
		t.Fatal("an unreadable log before the restart is not reported by the fixed text alone")
	}
}

// maskValue stands for the claim's redactor: it knows one whole value.
func maskValue(value string) func(string) string {
	return func(s string) string { return strings.ReplaceAll(s, value, "[redacted:environment]") }
}

// Every line of a failure is masked whole before it is cut: no part of a known value is left at the cut, wherever the
// line comes from.
func TestFailedComposeUpMasksKnownValuesBeforeItCutsALine(t *testing.T) {
	const value = "synthetic-app-value-Zq81Lm"
	across := strings.Repeat("x ", (upFailureLine-20)/2) + value
	app := svc("app", "running", func(s *dockercli.ContainerState) {
		s.Health, s.RestartCount, s.HealthLog = "unhealthy", 1, []string{across}
	})
	app.StartedAt = time.Now()
	f := &failingUpDocker{
		upErr:   errors.New("docker compose up: exit status 1: " + across + "\n" + across),
		planted: []dockercli.Container{app},
		logs:    map[string]string{"app": "Error: " + across + "\n" + across, "app before": across},
		redact:  maskValue(value),
	}
	_, err := bootFailing(t, f, 5*time.Second)
	if err == nil {
		t.Fatal("up did not fail")
	}
	msg := err.Error()
	for _, from := range []string{"health check: x", "before its last restart: x", "log: Error: x", "log: x", "\nx x"} {
		if !strings.Contains(msg, from) {
			t.Fatalf("no line %q in:\n%s", from, msg)
		}
	}
	if n := strings.Count(msg, value[:10]); n > 0 {
		t.Fatalf("%d lines keep the start of a known value:\n%s", n, msg)
	}
}

// What a service said before its restart is held to the same budget as its log, the lines nearest the restart first.
func TestFailedComposeUpKeepsTheLinesBeforeARestartWithinTheBudget(t *testing.T) {
	var planted []dockercli.Container
	logs := map[string]string{}
	const services = 40 // the budget of each is under the bytes of its lines before the restart
	for i := range services {
		name := fmt.Sprintf("s%02d", i)
		c := svc(name, "running", func(s *dockercli.ContainerState) { s.Health, s.RestartCount = "unhealthy", 1 })
		c.StartedAt = time.Now()
		planted = append(planted, c)
		lines := make([]string, upFailureBeforeRestart)
		for j := range lines {
			lines[j] = fmt.Sprintf("%s-line-%02d %s", name, j, strings.Repeat("y", upFailureLine))
		}
		logs[name+" before"] = strings.Join(lines, "\n")
	}
	_, err := bootFailing(t, &failingUpDocker{upErr: errors.New("exit status 1"), planted: planted, logs: logs}, 5*time.Second)
	if err == nil {
		t.Fatal("up did not fail")
	}
	msg := err.Error()
	if len(msg) > maxUpFailureBytes+services*upFailureLine {
		t.Fatalf("failure of %d bytes is past its bound", len(msg))
	}
	last, before := strings.Index(msg, fmt.Sprintf("s00-line-%02d", upFailureBeforeRestart-1)), strings.Index(msg, fmt.Sprintf("s00-line-%02d", upFailureBeforeRestart-2))
	if last < 0 || before < 0 || before > last || strings.Contains(msg, "s00-line-00") {
		t.Fatalf("want the newest lines, in order:\n%s", msg[:2000])
	}
}
