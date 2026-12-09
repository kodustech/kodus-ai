package hostinit

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/lifecycle"
)

// States of a unit, as systemctl reports them.
const (
	Inactive     = "inactive"
	Activating   = "activating"
	Active       = "active"
	Deactivating = "deactivating"
	Failed       = "failed"
)

// Results of a unit's last run, as systemctl show -p Result reports them.
const (
	resultSuccess    = "success"
	resultExitCode   = "exit-code"
	resultTimeout    = "timeout"
	resultDependency = "dependency"
	resultCondition  = "condition"
	resultAssert     = "assert"
	resultResources  = "resources"
	resultStartLimit = "start-limit-hit"
)

// dockerUnit is Docker itself: the VM's entrypoint runs dockerd, so a unit
// that requires it waits for Docker to answer.
const dockerUnit = "docker.service"

// Config is what a Supervisor runs units with.
type Config struct {
	// UnitsDir holds the installer's units (/etc/systemd/system).
	UnitsDir string
	// EnabledDir holds one empty file per enabled unit.
	EnabledDir string
	// RunDir records the process groups this boot started (pids/), so a
	// supervisor started again kills what the last one left running.
	RunDir  string
	Journal *Journal
	Log     *slog.Logger
	// Env is what every unit's process starts from (PATH, LANG), before its
	// EnvironmentFile values.
	Env []string
	// Shell runs a line of a unit that sets UMask= or LimitNOFILE= as
	// `sh -c 'umask M && ulimit -n N && exec "$0" "$@"' argv...`: the line
	// itself is never given to a shell.
	Shell string
	// DockerUp reports whether Docker answers.
	DockerUp func(context.Context) bool
	// ReloadDocker is `systemctl reload docker`: a SIGHUP to dockerd.
	ReloadDocker func() error
	// RaiseDockerNofile gives the running dockerd and containerd the
	// open-file limit docker.service asks for (LimitNOFILE=infinity), before
	// a unit that needs Docker starts. On a host whose init is not systemd,
	// Docker is started by that init and keeps its limit, and every gVisor
	// sandbox (whose sentry opens the container's files on the host)
	// inherits it: an agent37 host's 4096 fails a large build context.
	RaiseDockerNofile func() error
	// BootID names this boot: a process group recorded under another one is
	// not this boot's to kill.
	BootID func() string
	// Poll is how often a wait on Docker looks again.
	Poll time.Duration
	// DockerWait bounds a unit's wait for Docker.
	DockerWait time.Duration
}

// Supervisor runs the units. Every runner, timer and process waiter is a part
// of its group: stopping the group stops every unit the way `systemctl stop`
// does (ExecStop, SIGTERM, SIGKILL after TimeoutStopSec).
type Supervisor struct {
	cfg    Config
	g      *lifecycle.Group
	bootAt time.Time

	mu      sync.Mutex
	units   map[string]*unitState
	changed chan struct{} // closed and replaced on every state change
}

type unitState struct {
	state     string
	result    string
	run       *run // the service's runner or the timer's loop; nil when none
	starts    []time.Time
	activated time.Time // the last start of the service (a timer's OnUnitActiveSec)
}

// run is one runner of a unit; its context ends when the unit is asked to stop.
type run struct {
	ctx    context.Context
	cancel context.CancelFunc
	done   chan struct{}
}

// New is a supervisor whose runners are parts of g.
func New(cfg Config, g *lifecycle.Group) *Supervisor {
	if cfg.Log == nil {
		cfg.Log = slog.New(slog.DiscardHandler)
	}
	if cfg.Poll <= 0 {
		cfg.Poll = time.Second
	}
	if cfg.DockerWait <= 0 {
		cfg.DockerWait = 5 * time.Minute
	}
	if cfg.Shell == "" {
		cfg.Shell = "/bin/sh"
	}
	if cfg.BootID == nil {
		cfg.BootID = func() string { return "" }
	}
	return &Supervisor{cfg: cfg, g: g, bootAt: time.Now(), units: map[string]*unitState{}, changed: make(chan struct{})}
}

// Boot kills what a supervisor before this one left running in this boot,
// then starts every enabled unit.
func (s *Supervisor) Boot(ctx context.Context) {
	s.reapStale()
	names, err := s.Enabled()
	if err != nil {
		s.cfg.Log.Error("hostinit.boot", "err", err)
		return
	}
	s.cfg.Log.Info("hostinit.boot", "enabled", names)
	for _, err := range s.startMany(ctx, names) {
		s.cfg.Log.Error("hostinit.boot.start", "err", err)
	}
}

// --- state -------------------------------------------------------------------------------------------------------

func (s *Supervisor) unit(name string) *unitState {
	st := s.units[name]
	if st == nil {
		st = &unitState{state: Inactive}
		s.units[name] = st
	}
	return st
}

func (s *Supervisor) setLocked(name, state, result string) {
	st := s.unit(name)
	if st.state == state && st.result == result {
		return
	}
	st.state, st.result = state, result
	s.cfg.Log.Info("hostinit.unit", "unit", name, "state", state, "result", result)
	s.notifyLocked()
}

func (s *Supervisor) notifyLocked() {
	close(s.changed)
	s.changed = make(chan struct{})
}

func (s *Supervisor) set(name, state, result string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.setLocked(name, state, result)
}

func (s *Supervisor) changeCh() <-chan struct{} {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.changed
}

// Status is a unit's state and the result of its last run.
func (s *Supervisor) Status(name string) (state, result string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	st := s.unit(name)
	return st.state, st.result
}

func (s *Supervisor) hasRun(name string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.unit(name).run != nil
}

func (s *Supervisor) note(unit, format string, args ...any) {
	if s.cfg.Journal != nil {
		s.cfg.Journal.Note(unit, format, args...)
	}
}

// Failed is the units in the failed state, by name.
func (s *Supervisor) Failed() []string { return s.inState(Failed) }

// Jobs is the units starting or stopping, by name.
func (s *Supervisor) Jobs() []string {
	return append(s.inState(Activating), s.inState(Deactivating)...)
}

func (s *Supervisor) inState(state string) []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []string
	for n, st := range s.units {
		if st.state == state {
			out = append(out, n)
		}
	}
	slices.Sort(out)
	return out
}

// ResetFailed makes the failed units among names (all when none) inactive
// and forgets their recent starts.
func (s *Supervisor) ResetFailed(names ...string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for n, st := range s.units {
		if len(names) > 0 && !slices.Contains(names, n) {
			continue
		}
		st.starts = nil
		if st.state == Failed {
			s.setLocked(n, Inactive, st.result)
		}
	}
}

// allowStart counts a start against the unit's start limit.
func (s *Supervisor) allowStart(name string, u *Unit) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	st := s.unit(name)
	now := time.Now()
	st.starts = slices.DeleteFunc(st.starts, func(t time.Time) bool { return now.Sub(t) >= u.StartLimitInterval })
	if u.StartLimitBurst > 0 && u.StartLimitInterval > 0 && len(st.starts) >= u.StartLimitBurst {
		return false
	}
	st.starts = append(st.starts, now)
	return true
}

// --- enable ------------------------------------------------------------------------------------------------------

// Enable marks units to start at boot.
func (s *Supervisor) Enable(names ...string) error {
	if err := os.MkdirAll(s.cfg.EnabledDir, 0o755); err != nil { //nolint:gosec // G301: the names of enabled units, as /etc/systemd/system's links
		return err
	}
	for _, n := range names {
		if _, err := LoadUnit(s.cfg.UnitsDir, n); err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(s.cfg.EnabledDir, n), nil, 0o644); err != nil { //nolint:gosec // G306: an empty marker, readable as a unit file is
			return err
		}
	}
	return nil
}

// Disable removes units from what starts at boot.
func (s *Supervisor) Disable(names ...string) error {
	for _, n := range names {
		if !ValidName(n) {
			return fmt.Errorf("bad unit name %q", n)
		}
		if err := os.Remove(filepath.Join(s.cfg.EnabledDir, n)); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return nil
}

// IsEnabled reports whether a unit starts at boot.
func (s *Supervisor) IsEnabled(name string) bool {
	if !ValidName(name) {
		return false
	}
	_, err := os.Stat(filepath.Join(s.cfg.EnabledDir, name))
	return err == nil
}

// Enabled is the enabled units, by name.
func (s *Supervisor) Enabled() ([]string, error) {
	entries, err := os.ReadDir(s.cfg.EnabledDir)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var out []string
	for _, e := range entries {
		if ValidName(e.Name()) {
			out = append(out, e.Name())
		}
	}
	return out, nil
}

// --- start -------------------------------------------------------------------------------------------------------

// Start starts a unit; with block it returns once the unit is up (or failed).
func (s *Supervisor) Start(ctx context.Context, name string, block bool) error {
	if !ValidName(name) {
		return fmt.Errorf("bad unit name %q", name)
	}
	var err error
	switch kindOf(name) {
	case KindTarget:
		return s.startTarget(ctx, name, block)
	case KindTimer:
		err = s.startTimer(name)
	default:
		err = s.startService(ctx, name)
	}
	if err != nil || !block {
		return err
	}
	return s.waitStarted(ctx, name)
}

// startMany starts names together: each is marked starting before any runs,
// so their After= orders hold among them (a systemd transaction).
func (s *Supervisor) startMany(ctx context.Context, names []string) []error {
	s.mu.Lock()
	for _, n := range names {
		if st := s.unit(n); kindOf(n) == KindService && st.run == nil && st.state != Active {
			s.setLocked(n, Activating, "")
		}
	}
	s.mu.Unlock()
	var errs []error
	for _, n := range names {
		if err := s.Start(ctx, n, false); err != nil {
			errs = append(errs, err)
		}
	}
	return errs
}

func (s *Supervisor) startTarget(ctx context.Context, name string, block bool) error {
	if _, err := LoadUnit(s.cfg.UnitsDir, name); err != nil {
		return err
	}
	members := s.members(name, false)
	s.set(name, Active, resultSuccess)
	errs := s.startMany(ctx, members)
	if block {
		for _, m := range members {
			if err := s.waitStarted(ctx, m); err != nil {
				errs = append(errs, err)
			}
		}
	}
	return errors.Join(errs...)
}

// members is a target's units: its Wants=, the enabled units that name it in
// WantedBy=, and to stop it also those that name it in PartOf=.
func (s *Supervisor) members(target string, forStop bool) []string {
	t, err := LoadUnit(s.cfg.UnitsDir, target)
	if err != nil {
		return nil
	}
	set := map[string]bool{}
	for _, w := range t.Wants {
		if _, err := os.Stat(filepath.Join(s.cfg.UnitsDir, w)); err == nil && ValidName(w) {
			set[w] = true
		}
	}
	entries, err := os.ReadDir(s.cfg.UnitsDir)
	if err != nil {
		s.cfg.Log.Error("hostinit.members", "target", target, "err", err)
	}
	for _, e := range entries {
		n := e.Name()
		if e.IsDir() || !ValidName(n) || n == target {
			continue
		}
		u, err := LoadUnit(s.cfg.UnitsDir, n)
		if err != nil {
			s.cfg.Log.Warn("hostinit.unit_unreadable", "unit", n, "err", err)
			continue
		}
		if (s.IsEnabled(n) && slices.Contains(u.WantedBy, target)) || (forStop && slices.Contains(u.PartOf, target)) {
			set[n] = true
		}
	}
	out := make([]string, 0, len(set))
	for n := range set {
		out = append(out, n)
	}
	slices.Sort(out)
	return out
}

func (s *Supervisor) startService(ctx context.Context, name string) error {
	if _, err := os.Stat(filepath.Join(s.cfg.UnitsDir, name)); err != nil {
		s.mu.Lock()
		if st := s.unit(name); st.run == nil && st.state == Activating {
			s.setLocked(name, Failed, resultResources) // queued by a target, so nothing waits on it forever
		}
		s.mu.Unlock()
		return fmt.Errorf("unit %s not found", name)
	}
	for {
		s.mu.Lock()
		st := s.unit(name)
		r := st.run
		switch {
		case r == nil && st.state == Active: // a oneshot that remains: starting it again is nothing
			s.mu.Unlock()
			return nil
		case r == nil:
			r = s.newRun()
			st.run, st.activated = r, time.Now()
			s.setLocked(name, Activating, "")
			//nolint:contextcheck // the runner runs under its run's context (newRun), derived from the group's
			if !s.g.Go("unit "+name, func(context.Context) error { s.runService(name, r); return nil }) {
				st.run = nil
				s.setLocked(name, Inactive, "")
				s.mu.Unlock()
				return errors.New("the supervisor is stopping")
			}
			s.mu.Unlock()
			return nil
		case r.ctx.Err() == nil: // running
			s.mu.Unlock()
			return nil
		}
		s.mu.Unlock()
		// It is stopping: start it again once it stopped.
		select {
		case <-r.done:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

func (s *Supervisor) newRun() *run {
	ctx, cancel := context.WithCancel(s.g.Context())
	return &run{ctx: ctx, cancel: cancel, done: make(chan struct{})}
}

// waitStarted waits for a unit to settle: up (or done, for a oneshot), or failed.
func (s *Supervisor) waitStarted(ctx context.Context, name string) error {
	for {
		ch := s.changeCh()
		state, result := s.Status(name)
		switch {
		case state == Active:
			return nil
		case state == Failed:
			return fmt.Errorf("job for %s failed (result %s); see journalctl -u %s", name, result, name)
		case state == Inactive && (result == resultSuccess || result == resultCondition):
			return nil
		case state == Inactive:
			return fmt.Errorf("%s is inactive (result %q)", name, result)
		}
		select {
		case <-ch:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

// ended is a runner's last step: the unit has no runner any more.
func (s *Supervisor) ended(name string, r *run) {
	s.mu.Lock()
	if st := s.unit(name); st.run == r {
		st.run = nil
		if st.state == Activating || st.state == Deactivating {
			s.setLocked(name, Inactive, resultSuccess)
		} else {
			s.notifyLocked()
		}
	}
	s.mu.Unlock()
	r.cancel()
	close(r.done)
}

// --- a service's runner --------------------------------------------------------------------------------------------

func (s *Supervisor) runService(name string, r *run) {
	defer s.ended(name, r)
	for {
		u, err := LoadUnit(s.cfg.UnitsDir, name)
		if err != nil {
			s.note(name, "%v", err)
			s.set(name, Failed, resultResources)
			return
		}
		if !s.allowStart(name, u) {
			s.note(name, "start request repeated too quickly (%d starts within %s): failed until reset-failed", u.StartLimitBurst, u.StartLimitInterval)
			s.set(name, Failed, resultStartLimit)
			return
		}
		if c, ok := unmet(u.ConditionPathExists); !ok {
			s.note(name, "condition ConditionPathExists=%s not met: skipped", c)
			s.set(name, Inactive, resultCondition) // what Requires= counts as up, as in systemd
			return
		}
		res := s.attempt(u, r)
		if r.ctx.Err() != nil {
			s.set(name, Inactive, resultSuccess)
			return
		}
		if res == resultSuccess && u.Type == "oneshot" {
			if u.RemainAfterExit {
				s.set(name, Active, resultSuccess)
			} else {
				s.set(name, Inactive, resultSuccess)
			}
			return
		}
		if !restarts(u.Restart, res) {
			if res == resultSuccess {
				s.set(name, Inactive, res)
			} else {
				s.set(name, Failed, res)
			}
			return
		}
		s.note(name, "%s: restarting in %s", res, u.RestartDelay)
		s.set(name, Activating, "")
		t := time.NewTimer(u.RestartDelay)
		select {
		case <-t.C:
		case <-r.ctx.Done():
			t.Stop()
			s.set(name, Inactive, resultSuccess)
			return
		}
	}
}

func restarts(policy, res string) bool {
	switch policy {
	case "always":
		return true
	case "on-failure":
		return res != resultSuccess
	}
	return false
}

// attempt is one start of a service: its dependencies, assertions,
// ExecStartPre, the main command and ExecStartPost. For a oneshot it returns
// once they ran; for a simple service once its main process ended (or its
// bound unit went down, or it was asked to stop). The result is systemd's.
func (s *Supervisor) attempt(u *Unit, r *run) string {
	if res := s.waitDeps(u, r.ctx); res != "" {
		return res
	}
	if c, ok := unmet(u.AssertPathExists); !ok {
		s.note(u.Name, "assertion AssertPathExists=%s failed", c)
		return resultAssert
	}
	env, err := loadEnvironment(s.cfg.Env, u.EnvironmentFiles)
	if err != nil {
		s.note(u.Name, "%v", err)
		return resultResources
	}
	startCtx, cancel := r.ctx, context.CancelFunc(func() {})
	if u.TimeoutStart > 0 {
		startCtx, cancel = context.WithTimeout(r.ctx, u.TimeoutStart)
	}
	defer cancel()
	for _, line := range u.ExecStartPre {
		if res := s.runLine(startCtx, u, line, env); res != resultSuccess {
			return res
		}
	}
	if u.Type == "oneshot" {
		for _, line := range append(slices.Clone(u.ExecStart), u.ExecStartPost...) {
			if res := s.runLine(startCtx, u, line, env); res != resultSuccess {
				return res
			}
		}
		return resultSuccess
	}
	c, err := ParseExec(u.ExecStart[0], env.vars)
	if err != nil {
		s.note(u.Name, "ExecStart: %v", err)
		return resultResources
	}
	main, err := s.spawn(context.WithoutCancel(r.ctx), u, c.Argv, env)
	if err != nil {
		s.note(u.Name, "ExecStart %s: %v", c.Argv[0], err)
		return resultExitCode
	}
	for _, line := range u.ExecStartPost {
		if res := s.runLine(startCtx, u, line, env); res != resultSuccess {
			s.stopMain(r.ctx, u, main, env)
			return res
		}
	}
	s.set(u.Name, Active, "")
	return s.watchMain(u, r, main, env)
}

// watchMain waits for the main process of u to end, for u to be asked to
// stop, or for a unit it is bound to to go down.
func (s *Supervisor) watchMain(u *Unit, r *run, main *proc, env environment) string {
	for {
		ch := s.changeCh()
		for _, b := range u.BindsTo {
			if b == dockerUnit {
				continue
			}
			if state, _ := s.Status(b); state != Active {
				s.note(u.Name, "%s is %s: stopping", b, state)
				s.stopMain(r.ctx, u, main, env)
				return resultDependency
			}
		}
		select {
		case <-main.done:
			if main.err != nil {
				s.note(u.Name, "main process exited: %v", main.err)
				return resultExitCode
			}
			return resultSuccess
		case <-r.ctx.Done():
			s.stopMain(r.ctx, u, main, env)
			return resultSuccess
		case <-ch:
		}
	}
}

// waitDeps starts what u requires and waits for it, and for what u is
// ordered after that is starting. "" when u may start, else the result.
func (s *Supervisor) waitDeps(u *Unit, ctx context.Context) string { //nolint:revive // context-as-argument: the runner's context, after the unit it belongs to
	required := slices.Compact(slices.Sorted(slices.Values(append(slices.Clone(u.Requires), u.BindsTo...))))
	if slices.Contains(required, dockerUnit) || slices.Contains(u.After, dockerUnit) {
		if !s.waitDocker(ctx) && slices.Contains(required, dockerUnit) {
			if ctx.Err() == nil {
				s.note(u.Name, "%s: Docker did not answer within %s", dockerUnit, s.cfg.DockerWait)
			}
			return resultDependency
		}
		if s.cfg.RaiseDockerNofile != nil {
			if err := s.cfg.RaiseDockerNofile(); err != nil {
				s.note(u.Name, "%s: open-file limit: %v", dockerUnit, err)
			}
		}
	}
	var units []string
	for _, d := range required {
		if d != dockerUnit {
			units = append(units, d)
		}
	}
	for _, err := range s.startMany(ctx, units) {
		s.note(u.Name, "dependency: %v", err)
		return resultDependency
	}
	for _, w := range u.Wants {
		if _, err := os.Stat(filepath.Join(s.cfg.UnitsDir, w)); err == nil && ValidName(w) {
			if err := s.Start(ctx, w, false); err != nil {
				s.note(u.Name, "wanted %s: %v", w, err)
			}
		}
	}
	for {
		ch := s.changeCh()
		waiting := false
		for _, d := range append(slices.Clone(u.After), units...) {
			if d == dockerUnit || !ValidName(d) {
				continue
			}
			if state, _ := s.Status(d); state == Activating || state == Deactivating {
				waiting = true
				break
			}
		}
		if !waiting {
			break
		}
		select {
		case <-ch:
		case <-ctx.Done():
			return resultDependency
		}
	}
	for _, d := range units {
		state, result := s.Status(d)
		if state == Active || (state == Inactive && (result == resultSuccess || result == resultCondition)) {
			continue
		}
		s.note(u.Name, "dependency %s is %s (%s)", d, state, result)
		return resultDependency
	}
	return ""
}

func (s *Supervisor) waitDocker(ctx context.Context) bool {
	deadline := time.Now().Add(s.cfg.DockerWait)
	for {
		if s.cfg.DockerUp != nil && s.cfg.DockerUp(ctx) {
			return true
		}
		if s.cfg.DockerUp == nil || time.Now().After(deadline) {
			return false
		}
		t := time.NewTimer(s.cfg.Poll)
		select {
		case <-t.C:
		case <-ctx.Done():
			t.Stop()
			return false
		}
	}
}

// --- processes -----------------------------------------------------------------------------------------------------

// proc is a started process: the leader of its own process group.
type proc struct {
	pid  int
	done chan struct{}
	err  error // set before done is closed
}

// runLine runs one Exec line to its end. A line that outlives ctx is sent
// SIGTERM, then SIGKILL after the unit's TimeoutStopSec.
func (s *Supervisor) runLine(ctx context.Context, u *Unit, line string, env environment) string {
	c, err := ParseExec(line, env.vars)
	if err != nil {
		s.note(u.Name, "%v", err)
		return resultResources
	}
	p, err := s.spawn(ctx, u, c.Argv, env)
	if err != nil {
		s.note(u.Name, "%s: %v", c.Argv[0], err)
		if c.IgnoreFailure {
			return resultSuccess
		}
		return resultExitCode
	}
	<-p.done
	switch {
	case errors.Is(ctx.Err(), context.DeadlineExceeded):
		s.note(u.Name, "%s: timed out after TimeoutStartSec=%s", c.Argv[0], u.TimeoutStart)
		return resultTimeout
	case p.err != nil && !c.IgnoreFailure:
		s.note(u.Name, "%s: %v", c.Argv[0], p.err)
		return resultExitCode
	}
	return resultSuccess
}

// spawn starts argv for u in a process group of its own, its output in u's
// log, with only the supervisor's base environment and u's files. When ctx
// ends the group gets SIGTERM, then SIGKILL after the unit's TimeoutStopSec;
// a simple service's main process gets a context that never ends, and
// stopMain stops it.
func (s *Supervisor) spawn(ctx context.Context, u *Unit, argv []string, env environment) (*proc, error) {
	if u.UMask != "" || u.LimitNOFILE != "" {
		var pre []string
		if u.UMask != "" {
			pre = append(pre, "umask "+u.UMask) // checked: octal digits only (unit.go)
		}
		if u.LimitNOFILE != "" {
			n := u.LimitNOFILE // checked: digits or infinity
			if n == "infinity" {
				n = "unlimited"
			}
			pre = append(pre, "ulimit -n "+n)
		}
		argv = append([]string{s.cfg.Shell, "-c", strings.Join(pre, " && ") + ` && exec "$0" "$@"`}, argv...)
	}
	cmd := exec.CommandContext(ctx, argv[0], argv[1:]...) //nolint:gosec // G204: the argv of a root-owned unit's Exec line, run without a shell
	cmd.Cancel = func() error {
		signalGroup(cmd.Process.Pid, syscall.SIGTERM)
		return nil
	}
	out := s.cfg.Journal.Writer(u.Name)
	cmd.Stdout, cmd.Stderr = out, out
	cmd.Env = env.list
	cmd.Dir = "/"
	cmd.SysProcAttr = sysProcAttr()
	// After the process ended (or ctx did), what still holds its output or
	// outlived the TERM is cut: SIGKILL, pipes closed.
	cmd.WaitDelay = stopTimeout(u)
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	p := &proc{pid: cmd.Process.Pid, done: make(chan struct{})}
	if u.Nice != 0 {
		if err := setNice(p.pid, u.Nice); err != nil {
			s.note(u.Name, "Nice=%d: %v", u.Nice, err)
		}
	}
	s.record(u.Name, p.pid)
	wait := func() {
		err := cmd.Wait()
		out.Flush()
		if u.KillMode != "process" {
			signalGroup(p.pid, syscall.SIGKILL) // what the process left behind in its group
		}
		s.forget(u.Name, p.pid)
		p.err = err
		close(p.done)
	}
	if !s.g.Go("process "+u.Name, func(context.Context) error { wait(); return nil }) {
		signalGroup(p.pid, syscall.SIGKILL)
		wait()
		return nil, errors.New("the supervisor is stopping")
	}
	return p, nil
}

// stopMain stops a simple service's main process as systemd does: its
// ExecStop lines, then SIGTERM (the group, or only the main process for
// KillMode mixed and process), then SIGKILL to the group after TimeoutStopSec.
func (s *Supervisor) stopMain(parent context.Context, u *Unit, p *proc, env environment) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(parent), stopTimeout(u))
	defer cancel()
	for _, line := range u.ExecStop {
		s.runLine(ctx, u, line, env)
	}
	if u.KillMode == "control-group" {
		signalGroup(p.pid, syscall.SIGTERM)
	} else {
		signalProcess(p.pid, syscall.SIGTERM)
	}
	select {
	case <-p.done:
		return
	case <-ctx.Done():
	}
	s.note(u.Name, "did not stop within TimeoutStopSec=%s: killed", stopTimeout(u))
	signalGroup(p.pid, syscall.SIGKILL)
	<-p.done // Wait returns: the process is killed and WaitDelay bounds its pipes
}

func stopTimeout(u *Unit) time.Duration {
	if u.TimeoutStop <= 0 {
		return 24 * time.Hour
	}
	return u.TimeoutStop
}

// record keeps a process group of this boot, so that a supervisor started
// again after this one died kills it instead of starting a second copy (two
// cells under one identity).
func (s *Supervisor) record(unit string, pid int) {
	if s.cfg.RunDir == "" {
		return
	}
	dir := filepath.Join(s.cfg.RunDir, "pids")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		s.cfg.Log.Warn("hostinit.record", "err", err)
		return
	}
	if err := os.WriteFile(filepath.Join(dir, unit+"@"+strconv.Itoa(pid)), []byte(s.cfg.BootID()), 0o600); err != nil {
		s.cfg.Log.Warn("hostinit.record", "err", err)
	}
}

func (s *Supervisor) forget(unit string, pid int) {
	if s.cfg.RunDir == "" {
		return
	}
	if err := os.Remove(filepath.Join(s.cfg.RunDir, "pids", unit+"@"+strconv.Itoa(pid))); err != nil && !errors.Is(err, os.ErrNotExist) {
		s.cfg.Log.Warn("hostinit.forget", "err", err)
	}
}

// reapStale kills the process groups a previous supervisor recorded in this
// same boot (a record from another boot names pids that are not ours).
func (s *Supervisor) reapStale() {
	if s.cfg.RunDir == "" {
		return
	}
	dir := filepath.Join(s.cfg.RunDir, "pids")
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	boot := s.cfg.BootID()
	for _, e := range entries {
		path := filepath.Join(dir, e.Name())
		data, err := os.ReadFile(path) //nolint:gosec // G304: a record under the supervisor's own run directory
		at := strings.LastIndexByte(e.Name(), '@')
		if err == nil && at > 0 && boot != "" && string(data) == boot {
			if pid, err := strconv.Atoi(e.Name()[at+1:]); err == nil {
				s.cfg.Log.Warn("hostinit.stale_group_killed", "unit", e.Name()[:at], "pgid", pid)
				signalGroup(pid, syscall.SIGKILL)
			}
		}
		if err := os.Remove(path); err != nil {
			s.cfg.Log.Warn("hostinit.reap", "err", err)
		}
	}
}

// --- stop ----------------------------------------------------------------------------------------------------------

// Stop stops a unit, and first the running units that require it or are
// bound to it (a target: its members).
func (s *Supervisor) Stop(ctx context.Context, name string) error {
	if !ValidName(name) {
		return fmt.Errorf("bad unit name %q", name)
	}
	return s.stop(ctx, name, map[string]bool{})
}

func (s *Supervisor) stop(ctx context.Context, name string, seen map[string]bool) error {
	if seen[name] {
		return nil
	}
	seen[name] = true
	var errs []error
	if kindOf(name) == KindTarget {
		s.set(name, Inactive, resultSuccess)
		for _, m := range s.members(name, true) {
			errs = append(errs, s.stop(ctx, m, seen))
		}
		return errors.Join(errs...)
	}
	for _, d := range s.dependents(name) {
		errs = append(errs, s.stop(ctx, d, seen))
	}
	s.mu.Lock()
	st := s.unit(name)
	r := st.run
	switch {
	case r == nil && st.state == Active:
		s.setLocked(name, Inactive, resultSuccess)
	case r != nil && st.state != Inactive:
		s.setLocked(name, Deactivating, "")
	}
	s.mu.Unlock()
	if r == nil {
		return errors.Join(errs...)
	}
	r.cancel()
	select {
	case <-r.done:
	case <-ctx.Done():
		errs = append(errs, ctx.Err())
	}
	return errors.Join(errs...)
}

// dependents is the running services that require name or are bound to it.
func (s *Supervisor) dependents(name string) []string {
	s.mu.Lock()
	var names []string
	for n, st := range s.units {
		if kindOf(n) == KindService && n != name && (st.run != nil || st.state == Active) {
			names = append(names, n)
		}
	}
	s.mu.Unlock()
	slices.Sort(names)
	var out []string
	for _, n := range names {
		u, err := LoadUnit(s.cfg.UnitsDir, n)
		if err == nil && (slices.Contains(u.Requires, name) || slices.Contains(u.BindsTo, name)) {
			out = append(out, n)
		}
	}
	return out
}

// Restart stops a unit and starts it again, with the units its stop stopped.
func (s *Supervisor) Restart(ctx context.Context, name string, block bool) error {
	if !ValidName(name) {
		return fmt.Errorf("bad unit name %q", name)
	}
	var again []string
	if kindOf(name) == KindService {
		again = s.dependents(name)
	}
	if err := s.Stop(ctx, name); err != nil {
		return err
	}
	if err := s.Start(ctx, name, block); err != nil {
		return err
	}
	return errors.Join(s.startMany(ctx, again)...)
}

// --- timers --------------------------------------------------------------------------------------------------------

func (s *Supervisor) startTimer(name string) error {
	u, err := LoadUnit(s.cfg.UnitsDir, name)
	if err != nil {
		return err
	}
	svc := strings.TrimSuffix(name, ".timer") + ".service"
	if _, err := os.Stat(filepath.Join(s.cfg.UnitsDir, svc)); err != nil {
		return fmt.Errorf("%s: no %s to start", name, svc)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	st := s.unit(name)
	if st.run != nil {
		return nil
	}
	r := s.newRun()
	st.run = r
	s.setLocked(name, Active, "")
	if !s.g.Go("timer "+name, func(context.Context) error { s.runTimer(u, svc, r); return nil }) {
		st.run = nil
		s.setLocked(name, Inactive, "")
		return errors.New("the supervisor is stopping")
	}
	return nil
}

// runTimer starts svc when the timer elapses: OnBootSec after the supervisor
// started (at once when that is past), OnUnitActiveSec after svc's last
// start, and at every minute with OnCalendar=minutely. An elapse while svc
// still runs waits for it to end.
func (s *Supervisor) runTimer(u *Unit, svc string, r *run) {
	defer s.ended(u.Name, r)
	started := time.Now()
	bootFired := false
	lastMinute := started.Truncate(time.Minute)
	for {
		ch := s.changeCh()
		now := time.Now()
		s.mu.Lock()
		activated := s.unit(svc).activated
		s.mu.Unlock()
		var next time.Time
		due, boot, minute := false, false, false
		consider := func(t time.Time, kind string) {
			if !t.After(now) {
				due = true
				boot = boot || kind == "boot"
				minute = minute || kind == "minute"
				return
			}
			if next.IsZero() || t.Before(next) {
				next = t
			}
		}
		if u.OnBoot > 0 && !bootFired {
			consider(s.bootAt.Add(u.OnBoot), "boot")
		}
		if u.OnUnitActive > 0 && !activated.IsZero() {
			consider(activated.Add(u.OnUnitActive), "active")
		}
		if u.OnCalendarMinutely {
			consider(lastMinute.Add(time.Minute), "minute")
		}
		if due && !s.hasRun(svc) {
			bootFired = bootFired || boot
			if minute {
				lastMinute = now.Truncate(time.Minute)
			}
			if err := s.Start(r.ctx, svc, false); err != nil {
				s.note(u.Name, "%s: %v", svc, err)
			}
			continue
		}
		var elapse <-chan time.Time
		var t *time.Timer
		if !due && !next.IsZero() {
			t = time.NewTimer(next.Sub(now))
			elapse = t.C
		}
		select {
		case <-r.ctx.Done():
			if t != nil {
				t.Stop()
			}
			s.set(u.Name, Inactive, resultSuccess)
			return
		case <-ch:
		case <-elapse:
		}
		if t != nil {
			t.Stop()
		}
	}
}
