package dockergvisor

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/dockercli"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/redact"
)

const (
	// upFailureLogLines is how much of an unhealthy service's log a failed
	// up keeps; upFailureHealth its last health checks.
	upFailureLogLines = 80
	upFailureHealth   = 3
	// upFailureBeforeRestart is how much of the log just before the last restart is kept: a data service that died in its
	// first init only fails its checks after it, and the tail then says nothing of why it died.
	upFailureBeforeRestart = 12
	// upFailureRestartWindow is how far back that read goes.
	upFailureRestartWindow = 5 * time.Minute
	// upFailureReadLines is how far back an unhealthy service's log is read,
	// so its first exception line is kept even under a long stack
	// (redact.TailKeepingException).
	upFailureReadLines = 400
	// upFailureLine cuts each health output, log line and progress line.
	upFailureLine = 200
	// upFailureProgress is how many of compose's own progress lines close
	// the failure.
	upFailureProgress = 10
	// maxUpFailureBytes bounds the services' part of the failure; the agent
	// bounds the whole bundle again.
	maxUpFailureBytes = 48 << 10
	// upFailureTimeout bounds reading the services after the up ended.
	upFailureTimeout = 30 * time.Second
	// upStartSkew is how far before the up a container may have started and
	// still count as this up's.
	upStartSkew = 2 * time.Second
)

// upWatchEvery is how often a compose up that is waiting looks at its
// containers for one that has already failed (a variable for tests).
var upWatchEvery = 3 * time.Second

// upFailure is a failed compose up with what its services say: the state,
// last health checks and log tail of each that is not ready, then compose's
// own progress lines. It unwraps to the sentinel (exited, oom) when the
// wait was cut for a failed container, and to the compose error.
type upFailure struct {
	detail   string
	progress string
	cause    error
	sentinel error
}

func (e *upFailure) Error() string {
	var b strings.Builder
	if e.sentinel != nil {
		b.WriteString(e.sentinel.Error())
		b.WriteString("\n")
	}
	if e.detail != "" {
		b.WriteString(e.detail)
		b.WriteString("\n")
	}
	b.WriteString(e.progress)
	return strings.TrimRight(b.String(), "\n")
}

func (e *upFailure) Unwrap() []error {
	if e.sentinel != nil {
		return []error{e.sentinel, e.cause}
	}
	return []error{e.cause}
}

// composeUp runs compose up --wait and, while it waits, stops it when a
// container has exited with a failure or been OOM killed. Any failure is
// returned with what the project's services say.
func (b *projectBoot) composeUp() error {
	d, ctx := b.d, b.ctx
	upCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	done := make(chan error, 1)
	// A container this up did not start (one an earlier try left exited, before compose recreates it) is
	// never this up's failure; the margin covers the daemon's clock against ours.
	since := time.Now().Add(-upStartSkew)
	go func() { done <- d.d.ComposeUp(upCtx, b.project) }()
	tick := time.NewTicker(upWatchEvery)
	defer tick.Stop()
	var sentinel error
	var err error
wait:
	for {
		select {
		case err = <-done:
			break wait
		case <-tick.C:
			cs := projectContainers(upCtx, d, b.name)
			b.observeServices(cs)
			if s := failedIn(cs, since); s != nil {
				sentinel = driver.ErrServiceExited
				if s.State.OOMKilled {
					sentinel = driver.ErrServiceOOM
				}
				cancel()
				err = <-done
				if err == nil {
					err = errors.New("compose up stopped: " + serviceLabel(s))
				}
				break wait
			}
		}
	}
	if err == nil {
		return nil
	}
	rctx, stop := context.WithTimeout(context.WithoutCancel(ctx), upFailureTimeout)
	defer stop()
	mask := lineMask(b.req.Redact)
	return &upFailure{detail: d.serviceFailures(rctx, b.name, mask), progress: progressTail(err, mask), cause: err, sentinel: sentinel}
}

func serviceLabel(c *dockercli.Container) string {
	return c.Labels["com.docker.compose.service"]
}

func projectContainers(ctx context.Context, d *Driver, project string) []dockercli.Container {
	ids, err := d.d.IDs(ctx, dockercli.Filters{"label": {"com.docker.compose.project=" + project}})
	if err != nil || len(ids) == 0 {
		return nil
	}
	cs, err := d.d.Inspect(ctx, ids...)
	if err != nil {
		return nil
	}
	return cs
}

// failedIn is a container of the project that this up started and that
// has stopped with a failure or for memory, nil when none has. A restarting
// container, a finished one (exit 0), a running one (an OOM flag Docker kept
// from before a restart included) and one last started before `since` (an
// earlier try's, which compose is about to recreate) are not.
func failedIn(cs []dockercli.Container, since time.Time) *dockercli.Container {
	for i := range cs {
		s := cs[i].State
		if s.Restarting || s.Status == "restarting" {
			continue
		}
		if started := cs[i].StartedAt; !started.IsZero() && started.Before(since) {
			continue
		}
		stopped := s.Status == "exited" || s.Status == "dead"
		if stopped && (s.OOMKilled || s.ExitCode != 0) {
			return &cs[i]
		}
	}
	return nil
}

// serviceFailures is, for each service that is not ready, its state, its last
// health checks and the tail of its log, redacted with mask and within
// maxUpFailureBytes.
func (d *Driver) serviceFailures(ctx context.Context, project string, mask lineMask) string {
	var bad []dockercli.Container
	cs := projectContainers(ctx, d, project)
	for i := range cs {
		c := &cs[i]
		s := c.State
		notReady := s.OOMKilled || s.Restarting || s.RestartCount > 0 && s.Status != "running" ||
			s.Status == "restarting" || s.Status == "dead" || s.Status == "exited" && s.ExitCode != 0 ||
			s.Health == "unhealthy" || s.Health == "starting"
		if notReady && serviceLabel(c) != "" {
			bad = append(bad, *c)
		}
	}
	if len(bad) == 0 {
		return ""
	}
	budget := maxUpFailureBytes / len(bad)
	var out []string
	for i := range bad {
		c := &bad[i]
		s := c.State
		name := serviceLabel(c)
		out = append(out, mask.line(fmt.Sprintf("service %s: state=%s health=%s exit=%d oom=%t restarts=%d", name, s.Status, orNone(s.Health), s.ExitCode, s.OOMKilled, s.RestartCount)))
		hl := s.HealthLog
		if len(hl) > upFailureHealth {
			hl = hl[len(hl)-upFailureHealth:]
		}
		used := 0
		for _, h := range hl {
			line := "  health check: " + mask.line(strings.TrimSpace(h))
			used += len(line) + 1
			out = append(out, line)
		}
		if s.RestartCount > 0 && !c.StartedAt.IsZero() {
			before, err := d.d.ComposeLogsWindow(ctx, project, name, c.StartedAt.Add(-upFailureRestartWindow), c.StartedAt, upFailureBeforeRestart)
			if err != nil {
				before = []byte("unavailable: " + err.Error())
			}
			// At most half the budget: the log after the restart keeps the rest.
			said := slices.DeleteFunc(strings.Split(string(before), "\n"), func(l string) bool { return l == "" })
			kept, size := newestWithin(said, "  before its last restart: ", mask, budget/2-used)
			used += size
			out = append(out, kept...)
		}
		raw, err := d.d.ComposeLogs(ctx, project, name, upFailureReadLines)
		if err != nil {
			out = append(out, "  logs unavailable: "+mask.line(err.Error()))
			continue
		}
		text := strings.TrimRight(string(raw), "\n")
		if text == "" {
			continue
		}
		lines := redact.TailKeepingException(strings.Split(text, "\n"), upFailureLogLines)
		// The app's first exception line is kept before the budget takes the tail: it says why the app died.
		if len(lines) > 1 && redact.FirstException(lines) == 0 {
			pinned := "  log: " + mask.line(lines[0])
			used += len(pinned) + 1
			out = append(out, pinned)
			lines = lines[1:]
		}
		kept, _ := newestWithin(lines, "  log: ", mask, budget-used)
		out = append(out, kept...)
	}
	return strings.Join(out, "\n")
}

// newestWithin is the last of lines that fit in room bytes, in their order, each redacted with mask after prefix, and
// the bytes they take.
func newestWithin(lines []string, prefix string, mask lineMask, room int) (kept []string, size int) {
	for _, l := range slices.Backward(lines) {
		line := prefix + mask.line(l)
		if size+len(line)+1 > room {
			break
		}
		size += len(line) + 1
		kept = append(kept, line)
	}
	slices.Reverse(kept)
	return kept, size
}

func orNone(s string) string {
	if s == "" {
		return "none"
	}
	return s
}

// lineMask masks the claim's known values (driver.UpRequest.Redact); nil knows none.
type lineMask func(string) string

// line is a line redacted with the claim's values and the cell's patterns, then cut: whole first, since the part of a
// value a cut leaves matches nothing.
func (m lineMask) line(s string) string {
	if m != nil {
		s = m(s)
	}
	s, _ = redact.Patterns(s)
	s, _ = redact.Clip(s, upFailureLine)
	return s
}

// progressTail is the end of compose's own output in err, each line cut.
func progressTail(err error, mask lineMask) string {
	lines := strings.Split(strings.TrimRight(err.Error(), "\n"), "\n")
	if len(lines) > upFailureProgress {
		lines = lines[len(lines)-upFailureProgress:]
	}
	for i := range lines {
		lines[i] = mask.line(lines[i])
	}
	return strings.Join(lines, "\n")
}
