package hostinit

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

// Reply is what a systemctl command prints and exits with.
type Reply struct {
	Code   int    `json:"code"`
	Stdout string `json:"stdout"`
	Stderr string `json:"stderr"`
}

// ExitError is a command's own exit status (systemctl is-active exits 3 for
// a unit that is not active), for main to exit with.
type ExitError struct{ Code int }

func (e ExitError) Error() string { return fmt.Sprintf("exit status %d", e.Code) }

// systemctl's exit statuses (systemctl(1), "Exit status").
const (
	exitFailure    = 1
	exitNotActive  = 3
	exitNoSuchUnit = 5
)

func refuse(format string, args ...any) Reply {
	return Reply{Code: exitFailure, Stderr: "systemctl: " + fmt.Sprintf(format, args...) + " (not implemented by kodus hostinit)\n"}
}

func fail(code int, err error) Reply {
	return Reply{Code: code, Stderr: err.Error() + "\n"}
}

// unitArg is a unit name as systemctl reads one: a name without a type is a service.
func unitArg(a string) (string, error) {
	switch a[strings.LastIndexByte(a, '.')+1:] {
	case KindService, KindTarget, KindTimer:
	default:
		a += ".service"
	}
	if !ValidName(a) {
		return "", fmt.Errorf("invalid unit name %q", a)
	}
	return a, nil
}

// Systemctl answers a systemctl command line: the commands and options the
// installer (cell-host.sh), the cell (host_seal.go, update-watch) and the
// fleet (per-run-host.ts, host-logs.ts) use. Anything else is refused with
// exit status 1, never taken as done.
func (s *Supervisor) Systemctl(ctx context.Context, args []string) Reply {
	var noBlock, quiet, value, now, failed bool
	var props, words []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case a == "--no-block":
			noBlock = true
		case a == "-q" || a == "--quiet":
			quiet = true
		case a == "--no-legend" || a == "--no-pager" || a == "--plain" || a == "--system" || a == "--full" || a == "-l":
		case a == "--value":
			value = true
		case a == "--now":
			now = true
		case a == "--failed" || a == "--state=failed":
			failed = true
		case a == "-p" || a == "--property":
			rest := args[i+1:]
			if len(rest) == 0 {
				return refuse("%s needs a value", a)
			}
			props = append(props, strings.Split(rest[0], ",")...)
			i++
		case strings.HasPrefix(a, "--property="):
			props = append(props, strings.Split(strings.TrimPrefix(a, "--property="), ",")...)
		case strings.HasPrefix(a, "-p") && len(a) > 2:
			props = append(props, strings.Split(a[2:], ",")...)
		case strings.HasPrefix(a, "-"):
			return refuse("option %s", a)
		default:
			words = append(words, a)
		}
	}
	if len(words) == 0 {
		if !failed {
			return refuse("no command")
		}
		words = []string{"list-units"}
	}
	cmd := words[0]
	units := make([]string, 0, len(words)-1)
	for _, w := range words[1:] {
		u, err := unitArg(w)
		if err != nil {
			return fail(exitFailure, err)
		}
		units = append(units, u)
	}
	if now && cmd != "enable" && cmd != "disable" {
		return refuse("--now with %s", cmd)
	}
	switch cmd {
	case "list-units":
		if !failed || len(units) > 0 {
			return refuse("list-units without --failed")
		}
		return s.listFailed()
	case "daemon-reload":
		return Reply{} // units are read from their files at every start
	case "start", "stop", "restart":
		return s.jobs(ctx, cmd, units, !noBlock)
	case "reload":
		if len(units) != 1 || units[0] != dockerUnit {
			return refuse("reload of anything but docker")
		}
		if s.cfg.ReloadDocker == nil {
			return fail(exitFailure, errors.New("reload docker: no dockerd here"))
		}
		if err := s.cfg.ReloadDocker(); err != nil {
			return fail(exitFailure, err)
		}
		return Reply{}
	case "enable", "disable":
		return s.enable(ctx, cmd == "enable", now, noBlock, units)
	case "is-active", "is-enabled", "is-failed":
		return s.is(ctx, cmd, units, quiet)
	case "show":
		return s.show(units, props, value)
	case "reset-failed":
		s.ResetFailed(units...)
		return Reply{}
	case "list-jobs":
		var b strings.Builder
		for i, n := range s.Jobs() {
			fmt.Fprintf(&b, "%d %s start running\n", i+1, n)
		}
		if b.Len() == 0 {
			b.WriteString("No jobs running.\n")
		}
		return Reply{Stdout: b.String()}
	}
	return refuse("command %q", cmd)
}

func (s *Supervisor) listFailed() Reply {
	var b strings.Builder
	for _, n := range s.Failed() {
		desc := n
		if u, err := LoadUnit(s.cfg.UnitsDir, n); err == nil && u.Description != "" {
			desc = u.Description
		}
		fmt.Fprintf(&b, "%s loaded failed failed %s\n", n, desc)
	}
	return Reply{Stdout: b.String()}
}

func (s *Supervisor) jobs(ctx context.Context, cmd string, units []string, block bool) Reply {
	if len(units) == 0 {
		return refuse("%s without a unit", cmd)
	}
	var errs []error
	code := 0
	for _, u := range units {
		if u == dockerUnit {
			return refuse("%s docker: Docker is the VM's own (its entrypoint runs dockerd)", cmd)
		}
		if _, err := os.Stat(filepath.Join(s.cfg.UnitsDir, u)); err != nil && cmd != "stop" {
			errs = append(errs, fmt.Errorf("failed to %s %s: unit %s not found", cmd, u, u))
			code = exitNoSuchUnit
			continue
		}
		var err error
		switch cmd {
		case "start":
			err = s.Start(ctx, u, block)
		case "stop":
			err = s.Stop(ctx, u)
		default:
			err = s.Restart(ctx, u, block)
		}
		if err != nil {
			errs = append(errs, err)
			if code == 0 {
				code = exitFailure
			}
		}
	}
	if len(errs) > 0 {
		return fail(code, errors.Join(errs...))
	}
	return Reply{}
}

func (s *Supervisor) enable(ctx context.Context, on, now, noBlock bool, units []string) Reply {
	var err error
	if on {
		err = s.Enable(units...)
	} else {
		err = s.Disable(units...)
	}
	if err != nil {
		return fail(exitFailure, err)
	}
	if !now {
		return Reply{}
	}
	if on {
		return s.jobs(ctx, "start", units, !noBlock)
	}
	return s.jobs(ctx, "stop", units, true)
}

func (s *Supervisor) is(ctx context.Context, cmd string, units []string, quiet bool) Reply {
	if len(units) == 0 {
		return refuse("%s without a unit", cmd)
	}
	var b strings.Builder
	code := 0
	for _, u := range units {
		var word string
		var ok bool
		switch cmd {
		case "is-active":
			word, _ = s.Status(u)
			if u == dockerUnit {
				word = Inactive
				if s.cfg.DockerUp != nil && s.cfg.DockerUp(ctx) {
					word = Active
				}
			}
			ok = word == Active
		case "is-failed":
			word, _ = s.Status(u)
			ok = word == Failed
		default:
			word, ok = "disabled", s.IsEnabled(u)
			if ok {
				word = "enabled"
			}
		}
		if !ok {
			code = exitFailure
			if cmd == "is-active" {
				code = exitNotActive
			}
		}
		b.WriteString(word + "\n")
	}
	if quiet {
		b.Reset()
	}
	return Reply{Code: code, Stdout: b.String()}
}

func (s *Supervisor) show(units, props []string, value bool) Reply {
	if len(units) != 1 || len(props) == 0 {
		return refuse("show needs one unit and -p")
	}
	state, result := s.Status(units[0])
	var b strings.Builder
	for _, p := range props {
		var v string
		switch p {
		case "ActiveState":
			v = state
		case "Result":
			v = result
		case "UnitFileState":
			v = "disabled"
			if s.IsEnabled(units[0]) {
				v = "enabled"
			}
		default:
			return refuse("show -p %s", p)
		}
		if !value {
			b.WriteString(p + "=")
		}
		b.WriteString(v + "\n")
	}
	return Reply{Stdout: b.String()}
}

// Handler is the control socket's HTTP API: POST /v1/systemctl with
// {"args": [...]} answers a Reply.
func (s *Supervisor) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /v1/systemctl", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Args []string `json:"args"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req); err != nil || len(req.Args) > 64 {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		rep := s.Systemctl(r.Context(), req.Args)
		w.Header().Set("Content-Type", "application/json")
		if err := json.NewEncoder(w).Encode(rep); err != nil {
			s.cfg.Log.Warn("hostinit.control.reply", "err", err)
		}
	})
	return mux
}

// Listen opens the control socket at path. Its directory is root's alone
// (0700) and the socket 0600: only root reaches the supervisor.
func Listen(ctx context.Context, path string) (net.Listener, error) {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	if err := os.Chmod(dir, 0o700); err != nil { //nolint:gosec // G302: a directory needs its search bit; 0700 is root alone
		return nil, err
	}
	if st, err := os.Lstat(path); err == nil {
		if st.Mode().Type() != fs.ModeSocket {
			return nil, fmt.Errorf("%s exists and is not a socket", path)
		}
		if err := os.Remove(path); err != nil {
			return nil, err
		}
	}
	var lc net.ListenConfig
	l, err := lc.Listen(ctx, "unix", path)
	if err != nil {
		return nil, err
	}
	if err := os.Chmod(path, 0o600); err != nil {
		_ = l.Close()
		return nil, err
	}
	return l, nil
}

// Call sends a systemctl command line to the supervisor on the socket at sock.
func Call(ctx context.Context, sock string, args []string) (Reply, error) {
	body, err := json.Marshal(map[string][]string{"args": args})
	if err != nil {
		return Reply{}, err
	}
	tr := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, "unix", sock)
	}}
	defer tr.CloseIdleConnections()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://hostinit/v1/systemctl", bytes.NewReader(body))
	if err != nil {
		return Reply{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := (&http.Client{Transport: tr}).Do(req)
	if err != nil {
		return Reply{}, fmt.Errorf("the kodus hostinit supervisor does not answer on %s: %w", sock, err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<10))
		return Reply{}, fmt.Errorf("hostinit: %s: %s", resp.Status, strings.TrimSpace(string(msg)))
	}
	var rep Reply
	if err := json.NewDecoder(io.LimitReader(resp.Body, 16<<20)).Decode(&rep); err != nil {
		return Reply{}, err
	}
	return rep, nil
}
