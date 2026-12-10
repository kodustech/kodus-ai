package hostinit

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestSystemctlAnswersTheFleetsRepairAndTheInstallersCalls(t *testing.T) {
	h := newHost(t)
	ctx := context.Background()
	h.unit("kodus-cell-enroll.service", "[Unit]\nDescription=enroll\n[Service]\nType=oneshot\nExecStart=/bin/false\n")
	h.unit("kodus-cell.service", "[Service]\nExecStart=/bin/sleep 30\n")

	if r := h.s.Systemctl(ctx, []string{"start", "kodus-cell-enroll.service"}); r.Code != exitFailure {
		t.Errorf("a failed start: %+v", r)
	}
	// per-run-host.ts REPAIR_READ_COMMAND, then REPAIR_COMMAND.
	if r := h.s.Systemctl(ctx, []string{"--failed", "--no-legend", "--no-pager"}); r.Stdout != "kodus-cell-enroll.service loaded failed failed enroll\n" {
		t.Errorf("--failed: %+v", r)
	}
	if r := h.s.Systemctl(ctx, []string{"reset-failed"}); r.Code != 0 {
		t.Errorf("reset-failed: %+v", r)
	}
	if r := h.s.Systemctl(ctx, []string{"start", "--no-block", "kodus-cell.service"}); r.Code != 0 {
		t.Errorf("start --no-block: %+v", r)
	}
	h.waitFor("kodus-cell.service", Active)
	if r := h.s.Systemctl(ctx, []string{"--failed"}); r.Stdout != "" {
		t.Errorf("after reset-failed: %q", r.Stdout)
	}
	if r := h.s.Systemctl(ctx, []string{"is-active", "kodus-cell"}); r.Code != 0 || r.Stdout != "active\n" {
		t.Errorf("is-active: %+v", r)
	}
	if r := h.s.Systemctl(ctx, []string{"is-active", "-q", "kodus-cell-enroll"}); r.Code != exitNotActive || r.Stdout != "" {
		t.Errorf("is-active -q of an inactive unit: %+v", r)
	}
	if r := h.s.Systemctl(ctx, []string{"show", "kodus-cell.service", "-p", "ActiveState", "--value"}); r.Stdout != "active\n" {
		t.Errorf("show: %+v", r)
	}
	if r := h.s.Systemctl(ctx, []string{"enable", "kodus-cell.service"}); r.Code != 0 || !h.s.IsEnabled("kodus-cell.service") {
		t.Errorf("enable: %+v", r)
	}
	if r := h.s.Systemctl(ctx, []string{"disable", "--now", "kodus-cell.service"}); r.Code != 0 || h.s.IsEnabled("kodus-cell.service") {
		t.Errorf("disable --now: %+v", r)
	}
	if state, _ := h.s.Status("kodus-cell.service"); state != Inactive {
		t.Errorf("after disable --now: %s", state)
	}
	if r := h.s.Systemctl(ctx, []string{"start", "nope.service"}); r.Code != exitNoSuchUnit {
		t.Errorf("an unknown unit: %+v", r)
	}
}

func TestSystemctlRefusesWhatItDoesNotImplement(t *testing.T) {
	h := newHost(t)
	for _, args := range [][]string{{"mask", "x"}, {"start", "--now", "x"}, {"show", "x", "-p", "MainPID"}, {"--user", "start", "x"}, {"reload", "x"}, {"start", "docker"}, {"start", "../x"}} {
		if r := h.s.Systemctl(context.Background(), args); r.Code == 0 {
			t.Errorf("%v: accepted: %+v", args, r)
		}
	}
}

func TestReloadDockerSignalsDockerd(t *testing.T) {
	h := newHost(t)
	reloaded := 0
	h.s.cfg.ReloadDocker = func() error { reloaded++; return nil }
	if r := h.s.Systemctl(context.Background(), []string{"reload", "docker"}); r.Code != 0 || reloaded != 1 {
		t.Errorf("%+v, %d", r, reloaded)
	}
}

// The control socket: only its owner reaches it, and a client gets the
// supervisor's reply and exit status.
func TestTheControlSocketIsRootsAloneAndAnswers(t *testing.T) {
	h := newHost(t)
	h.unit("svc.service", "[Service]\nExecStart=/bin/sleep 30\n")
	dir, err := os.MkdirTemp("", "hi") // short: a unix socket path is at most ~104 bytes on darwin
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	sock := filepath.Join(dir, "ctl", "control.sock")
	l, err := Listen(context.Background(), sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: h.s.Handler(), ReadHeaderTimeout: time.Second}
	go func() { _ = srv.Serve(l) }()
	t.Cleanup(func() { _ = srv.Close() })
	for path, want := range map[string]os.FileMode{filepath.Dir(sock): 0o700, sock: 0o600} {
		if st, err := os.Stat(path); err != nil || st.Mode().Perm() != want {
			t.Errorf("%s: %v %v, want %v", path, st.Mode().Perm(), err, want)
		}
	}
	rep, err := Call(context.Background(), sock, []string{"start", "svc"})
	if err != nil || rep.Code != 0 {
		t.Fatalf("%+v %v", rep, err)
	}
	rep, err = Call(context.Background(), sock, []string{"is-active", "svc.service"})
	if err != nil || rep.Code != 0 || rep.Stdout != "active\n" {
		t.Errorf("%+v %v", rep, err)
	}
	if _, err := Call(context.Background(), filepath.Join(dir, "none.sock"), []string{"is-active", "x"}); err == nil || !strings.Contains(err.Error(), "does not answer") {
		t.Errorf("no supervisor: %v", err)
	}
}
