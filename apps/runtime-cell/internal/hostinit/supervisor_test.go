package hostinit

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/lifecycle"
)

// host is a supervisor over unit files of a test's own, running real
// processes, with a Docker that always answers.
type host struct {
	t    *testing.T
	dir  string
	s    *Supervisor
	boot string
}

func newHost(t *testing.T) *host {
	t.Helper()
	dir := t.TempDir()
	h := &host{t: t, dir: dir, boot: "boot-1"}
	g := lifecycle.New(context.Background())
	h.s = New(Config{
		UnitsDir: filepath.Join(dir, "units"), EnabledDir: filepath.Join(dir, "enabled"), RunDir: filepath.Join(dir, "run"),
		Journal: &Journal{Dir: filepath.Join(dir, "logs")}, Env: []string{"PATH=/usr/bin:/bin"},
		DockerUp: func(context.Context) bool { return true }, Poll: 10 * time.Millisecond,
		BootID: func() string { return h.boot },
	}, g)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if err := g.Stop(ctx); err != nil {
			t.Errorf("stop: %v", err)
		}
	})
	return h
}

func (h *host) unit(name, body string) { writeFile(h.t, filepath.Join(h.dir, "units", name), body) }

func (h *host) path(name string) string { return filepath.Join(h.dir, name) }

// waitFor waits for a unit to reach state.
func (h *host) waitFor(name, state string) {
	h.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	for {
		ch := h.s.changeCh()
		if got, _ := h.s.Status(name); got == state {
			return
		}
		select {
		case <-ch:
		case <-ctx.Done():
			got, result := h.s.Status(name)
			h.t.Fatalf("%s is %s (%s), want %s; its log:\n%s", name, got, result, state, h.log(name))
		}
	}
}

// eventually waits for cond, polling.
func (h *host) eventually(what string, cond func() bool) {
	h.t.Helper()
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
		if cond() {
			return
		}
	}
	h.t.Fatalf("never: %s", what)
}

func (h *host) log(name string) string {
	b, _ := os.ReadFile(filepath.Join(h.dir, "logs", name+".log"))
	return string(b)
}

func (h *host) lines(name string) int {
	b, _ := os.ReadFile(h.path(name))
	return strings.Count(string(b), "\n")
}

// counter is an Exec line that counts its runs in file and fails the first
// `fail` of them; then it runs `then`.
func counter(file string, fail int, then string) string {
	return `/bin/sh -c 'c=$(cat ` + file + ` 2>/dev/null || echo 0); echo $((c+1)) > ` + file + `; [ $c -ge ` + strconv.Itoa(fail) + ` ] || exit 3; ` + then + `'`
}

func TestServiceRunsWithItsEnvironmentFileAndStops(t *testing.T) {
	h := newHost(t)
	writeFile(t, h.path("svc.env"), "NAME=cell\nARGS=\"-a 1 -b 2\"\n")
	h.unit("svc.service", "[Service]\nEnvironmentFile="+h.path("svc.env")+"\nExecStart=/bin/sh -c 'echo started ${NAME} \"$@\"; exec sleep 30' sh $ARGS\n")
	if err := h.s.Start(context.Background(), "svc.service", true); err != nil {
		t.Fatal(err)
	}
	h.eventually("the line in the log", func() bool { return strings.Contains(h.log("svc.service"), "svc: started cell -a 1 -b 2") })
	if err := h.s.Stop(context.Background(), "svc.service"); err != nil {
		t.Fatal(err)
	}
	if state, _ := h.s.Status("svc.service"); state != Inactive {
		t.Fatalf("after stop: %s", state)
	}
	if entries, _ := os.ReadDir(filepath.Join(h.dir, "run", "pids")); len(entries) != 0 {
		t.Errorf("a stopped unit's process group is still recorded: %v", entries)
	}
}

func TestServiceRestartsOnFailureUntilItStaysUp(t *testing.T) {
	h := newHost(t)
	h.unit("svc.service", "[Service]\nRestart=on-failure\nRestartSec=10ms\nExecStart="+counter(h.path("n"), 2, "exec sleep 30")+"\n")
	if err := h.s.Start(context.Background(), "svc.service", false); err != nil {
		t.Fatal(err)
	}
	h.waitFor("svc.service", Active)
	h.eventually("three runs", func() bool { b, _ := os.ReadFile(h.path("n")); return strings.TrimSpace(string(b)) == "3" })
	if !strings.Contains(h.log("svc.service"), "exit-code: restarting in 10ms") {
		t.Errorf("log:\n%s", h.log("svc.service"))
	}
}

// systemd fails a unit for good (result "dependency") when a unit it
// requires failed, even if that one comes back under its own Restart=: on
// a systemd host a cell whose enrollment failed once never started (2026-12-03). Here
// the unit waits for the restart and starts.
func TestAUnitWhoseRequiredUnitFailedOnceStartsWhenItComesBack(t *testing.T) {
	h := newHost(t)
	h.unit("dep.service", "[Service]\nType=oneshot\nRemainAfterExit=yes\nRestart=on-failure\nRestartSec=10ms\nExecStart="+counter(h.path("n"), 1, "exit 0")+"\n")
	h.unit("svc.service", "[Unit]\nRequires=dep.service\nAfter=dep.service\n[Service]\nRestart=on-failure\nRestartSec=10ms\nExecStart=/bin/sleep 30\n")
	if err := h.s.Start(context.Background(), "svc.service", false); err != nil {
		t.Fatal(err)
	}
	h.waitFor("svc.service", Active)
	if state, _ := h.s.Status("dep.service"); state != Active {
		t.Errorf("dep is %s", state)
	}
}

// An enrolled host skips the enrollment (ConditionPathExists=!identity): the
// units that require it start, as in systemd.
func TestAUnitSkippedByItsConditionCountsAsUpForWhatRequiresIt(t *testing.T) {
	h := newHost(t)
	writeFile(t, h.path("identity"), "x")
	h.unit("enroll.service", "[Unit]\nConditionPathExists=!"+h.path("identity")+"\n[Service]\nType=oneshot\nRemainAfterExit=yes\nExecStart=/bin/false\n")
	h.unit("svc.service", "[Unit]\nRequires=enroll.service\nAfter=enroll.service\n[Service]\nExecStart=/bin/sleep 30\n")
	if err := h.s.Start(context.Background(), "svc.service", true); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(h.log("enroll.service"), "not met: skipped") {
		t.Errorf("enroll log:\n%s", h.log("enroll.service"))
	}
}

// The cell is bound to its egress: when the egress goes down the cell stops,
// and once the egress is back under its Restart= the cell starts again.
func TestAUnitBoundToAnotherStopsWithItAndStartsAgainWhenItIsBack(t *testing.T) {
	h := newHost(t)
	// The egress's first run comes up, then dies half a second later; its second stays.
	egress := strings.Replace(counter(h.path("e"), 1, "exec sleep 30"), "|| exit 3", "|| { sleep 0.5; exit 3; }", 1)
	h.unit("egress.service", "[Service]\nRestart=on-failure\nRestartSec=10ms\nExecStart="+egress+"\n")
	h.unit("cell.service", "[Unit]\nBindsTo=egress.service\nAfter=egress.service\n[Service]\nRestart=on-failure\nRestartSec=10ms\nExecStart=/bin/sh -c 'echo up >> "+h.path("c")+"; exec sleep 30'\n")
	if err := h.s.Start(context.Background(), "cell.service", false); err != nil {
		t.Fatal(err)
	}
	h.eventually("the cell up twice", func() bool { return h.lines("c") == 2 })
	h.waitFor("cell.service", Active)
	h.waitFor("egress.service", Active)
	if !strings.Contains(h.log("cell.service"), "egress.service is activating: stopping") {
		t.Errorf("cell log:\n%s", h.log("cell.service"))
	}
}

func TestStoppingAUnitStopsWhatRequiresItFirstAndNothingComesBack(t *testing.T) {
	h := newHost(t)
	h.unit("egress.service", "[Service]\nRestart=on-failure\nExecStart=/bin/sleep 30\n")
	h.unit("cell.service", "[Unit]\nBindsTo=egress.service\nAfter=egress.service\n[Service]\nRestart=on-failure\nRestartSec=10ms\nExecStart=/bin/sleep 30\n")
	if err := h.s.Start(context.Background(), "cell.service", true); err != nil {
		t.Fatal(err)
	}
	if err := h.s.Stop(context.Background(), "egress.service"); err != nil {
		t.Fatal(err)
	}
	time.Sleep(200 * time.Millisecond)
	for _, u := range []string{"cell.service", "egress.service"} {
		if state, _ := h.s.Status(u); state != Inactive {
			t.Errorf("%s is %s", u, state)
		}
	}
}

func TestStopRunsExecStopThenTerminatesTheGroup(t *testing.T) {
	h := newHost(t)
	h.unit("svc.service", "[Service]\nExecStart=/bin/sh -c 'trap \"echo term >> "+h.path("f")+"; exit 0\" TERM; while :; do sleep 0.05; done'\nExecStop=/bin/sh -c 'echo stop >> "+h.path("f")+"'\n")
	if err := h.s.Start(context.Background(), "svc.service", true); err != nil {
		t.Fatal(err)
	}
	time.Sleep(100 * time.Millisecond) // the trap is set
	if err := h.s.Stop(context.Background(), "svc.service"); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(h.path("f")); string(b) != "stop\nterm\n" {
		t.Errorf("got %q", b)
	}
}

func TestUMaskAndLimitNOFILEApplyToTheLine(t *testing.T) {
	h := newHost(t)
	h.unit("svc.service", "[Service]\nType=oneshot\nUMask=0077\nLimitNOFILE=1024\nExecStart=/bin/sh -c 'umask; ulimit -n'\n")
	if err := h.s.Start(context.Background(), "svc.service", true); err != nil {
		t.Fatal(err)
	}
	if l := h.log("svc.service"); !strings.Contains(l, "svc: 0077\n") || !strings.Contains(l, "svc: 1024\n") {
		t.Errorf("log:\n%s", l)
	}
}

// Docker on a host whose init is not systemd (an agent37 host: its own
// entrypoint starts dockerd) runs with that init's open-file limit, and every
// gVisor sandbox inherits it; a unit that needs Docker starts after Docker's
// limit was raised.
func TestAUnitThatRequiresDockerStartsAfterDockersOpenFileLimitWasRaised(t *testing.T) {
	h := newHost(t)
	raised := h.path("raised")
	h.s.cfg.RaiseDockerNofile = func() error { return os.WriteFile(raised, nil, 0o600) }
	h.unit("svc.service", "[Unit]\nRequires=docker.service\nAfter=docker.service\n[Service]\nType=oneshot\nExecStart=/bin/sh -c 'test -e "+raised+" && echo raised-first'\n")
	if err := h.s.Start(context.Background(), "svc.service", true); err != nil {
		t.Fatal(err)
	}
	if l := h.log("svc.service"); !strings.Contains(l, "raised-first") {
		t.Errorf("log:\n%s", l)
	}
}

func TestATargetStartsItsWantsAndTheEnabledUnitsWantedByIt(t *testing.T) {
	h := newHost(t)
	h.unit("top.target", "[Unit]\nWants=a.service\n")
	h.unit("a.service", "[Service]\nExecStart=/bin/sleep 30\n")
	h.unit("b.service", "[Service]\nExecStart=/bin/sleep 30\n[Install]\nWantedBy=top.target\n")
	h.unit("c.service", "[Service]\nExecStart=/bin/sleep 30\n[Install]\nWantedBy=top.target\n")
	if err := h.s.Enable("b.service"); err != nil {
		t.Fatal(err)
	}
	if err := h.s.Start(context.Background(), "top.target", true); err != nil {
		t.Fatal(err)
	}
	for u, want := range map[string]string{"a.service": Active, "b.service": Active, "c.service": Inactive} {
		if state, _ := h.s.Status(u); state != want {
			t.Errorf("%s is %s, want %s", u, state, want)
		}
	}
	if err := h.s.Stop(context.Background(), "top.target"); err != nil {
		t.Fatal(err)
	}
	if state, _ := h.s.Status("b.service"); state != Inactive {
		t.Errorf("b after the target's stop: %s", state)
	}
}

func TestATimerRunsItsServiceAtBootAndAgainAfterEachStart(t *testing.T) {
	h := newHost(t)
	h.unit("tick.timer", "[Timer]\nOnBootSec=10ms\nOnUnitActiveSec=100ms\n")
	h.unit("tick.service", "[Service]\nType=oneshot\nExecStart=/bin/sh -c 'echo x >> "+h.path("ticks")+"'\n")
	if err := h.s.Start(context.Background(), "tick.timer", false); err != nil {
		t.Fatal(err)
	}
	h.eventually("three ticks", func() bool { return h.lines("ticks") >= 3 })
	if err := h.s.Stop(context.Background(), "tick.timer"); err != nil {
		t.Fatal(err)
	}
	n := h.lines("ticks")
	time.Sleep(300 * time.Millisecond)
	if h.lines("ticks") > n+1 {
		t.Errorf("the stopped timer still ticks: %d then %d", n, h.lines("ticks"))
	}
}

func TestStartLimitFailsAUnitThatKeepsFailing(t *testing.T) {
	h := newHost(t)
	h.unit("svc.service", "[Unit]\nStartLimitBurst=3\nStartLimitIntervalSec=1h\n[Service]\nRestart=always\nRestartSec=0\nExecStart=/bin/false\n")
	if err := h.s.Start(context.Background(), "svc.service", false); err != nil {
		t.Fatal(err)
	}
	h.waitFor("svc.service", Failed)
	if _, result := h.s.Status("svc.service"); result != resultStartLimit {
		t.Errorf("result %s", result)
	}
}

// A supervisor started again after one that died kills the process groups the
// dead one left in this boot (a second cell under the same identity), and
// leaves alone those recorded under another boot.
func TestBootKillsTheGroupsAPreviousSupervisorLeftInThisBoot(t *testing.T) {
	h := newHost(t)
	pids := filepath.Join(h.dir, "run", "pids")
	start := func() *exec.Cmd {
		c := exec.Command("/bin/sleep", "30")
		c.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		if err := c.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = c.Process.Kill(); _, _ = c.Process.Wait() })
		return c
	}
	ours, other := start(), start()
	writeFile(t, filepath.Join(pids, "cell.service@"+strconv.Itoa(ours.Process.Pid)), "boot-1")
	writeFile(t, filepath.Join(pids, "cell.service@"+strconv.Itoa(other.Process.Pid)), "boot-0")
	h.s.Boot(context.Background())
	if st, err := ours.Process.Wait(); err != nil || st.Sys().(syscall.WaitStatus).Signal() != syscall.SIGKILL {
		t.Errorf("this boot's group: %v %v", st, err)
	}
	if err := other.Process.Signal(syscall.Signal(0)); err != nil {
		t.Errorf("another boot's pid was signalled: %v", err)
	}
	if entries, _ := os.ReadDir(pids); len(entries) != 0 {
		t.Errorf("records left: %v", entries)
	}
}
