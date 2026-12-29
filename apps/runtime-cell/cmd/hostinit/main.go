// Command hostinit runs a cell host's systemd units on a VM with no systemd
// (agent37, internal/hostinit): `hostinit boot` from the VM's entrypoint, and
// the same binary under the names systemctl and journalctl for the
// installer, the cell and the fleet.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/hostinit"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/lifecycle"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/telemetry"
)

const (
	defaultSocket  = "/run/kodus-hostinit/control.sock"
	defaultLogDir  = "/var/log/kodus-hostinit"
	defaultEnabled = "/etc/kodus-hostinit/enabled"
)

func main() {
	log := slog.New(telemetry.NewHandler(slog.NewJSONHandler(os.Stderr, nil)))
	err := run(os.Args, os.Stdout, os.Stderr, log)
	var ec hostinit.ExitError
	switch {
	case errors.As(err, &ec):
		os.Exit(ec.Code)
	case err != nil:
		log.Error("hostinit.failed", "err", err)
		os.Exit(lifecycle.ExitCode(err))
	}
}

func run(args []string, stdout, stderr io.Writer, log *slog.Logger) error {
	switch filepath.Base(args[0]) {
	case "systemctl":
		return systemctl(args[1:], stdout, stderr)
	case "journalctl":
		return journalctl(args[1:], stdout)
	}
	if len(args) < 2 {
		return lifecycle.Usage(errors.New("usage: hostinit boot [flags], hostinit verify [UNITS_DIR], hostinit systemctl ARGS or hostinit journalctl ARGS"))
	}
	switch args[1] {
	case "boot":
		return boot(args[2:], log)
	case "verify":
		dir := "/etc/systemd/system"
		if len(args) > 2 {
			dir = args[2]
		}
		ok, err := hostinit.VerifyUnits(dir)
		fmt.Fprintf(stdout, "%d units run here: %v\n", len(ok), ok)
		return err
	case "systemctl":
		return systemctl(args[2:], stdout, stderr)
	case "journalctl":
		return journalctl(args[2:], stdout)
	}
	return lifecycle.Usage(fmt.Errorf("unknown command %q", args[1]))
}

func systemctl(args []string, stdout, stderr io.Writer) error {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()
	rep, err := hostinit.Call(ctx, socketPath(), args)
	if err != nil {
		return err
	}
	fmt.Fprint(stdout, rep.Stdout)
	fmt.Fprint(stderr, rep.Stderr)
	if rep.Code != 0 {
		return hostinit.ExitError{Code: rep.Code}
	}
	return nil
}

func journalctl(args []string, stdout io.Writer) error {
	dir := os.Getenv("KODUS_HOSTINIT_LOG_DIR")
	if dir == "" {
		dir = defaultLogDir
	}
	out, err := hostinit.Journalctl(dir, args)
	if err != nil {
		return lifecycle.Usage(err)
	}
	fmt.Fprint(stdout, out)
	return nil
}

func socketPath() string {
	if s := os.Getenv("KODUS_HOSTINIT_SOCKET"); s != "" {
		return s
	}
	return defaultSocket
}

func boot(args []string, log *slog.Logger) error {
	fs := flag.NewFlagSet("boot", flag.ContinueOnError)
	units := fs.String("units-dir", "/etc/systemd/system", "the installer's units")
	enabled := fs.String("enabled-dir", defaultEnabled, "one empty file per enabled unit")
	runDir := fs.String("run-dir", "/run/kodus-hostinit", "this boot's process groups (and the control socket's directory)")
	logDir := fs.String("log-dir", defaultLogDir, "each unit's log (journalctl reads it)")
	logMB := fs.Int64("log-max-mb", 32, "a unit's log past this many MiB is rotated once")
	docker := fs.String("docker", "/usr/bin/docker", "the docker binary: docker.service is up when `docker info` answers")
	grace := fs.Duration("stop-grace", 150*time.Second, "how long a stop of the host waits for the units' own stops")
	if err := fs.Parse(args); err != nil {
		return lifecycle.Usage(err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()
	journal := &hostinit.Journal{Dir: *logDir, MaxBytes: *logMB << 20}
	cfg := hostinit.Config{
		UnitsDir: *units, EnabledDir: *enabled, RunDir: *runDir, Journal: journal, Log: log,
		Env:      []string{"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "LANG=C.UTF-8"},
		DockerUp: hostinit.DockerInfo(*docker), ReloadDocker: hostinit.ReloadDockerd, BootID: hostinit.BootID,
		RaiseDockerNofile: hostinit.RaiseDockerNofile,
	}
	return lifecycle.Run(ctx, lifecycle.Within(*grace), func(g *lifecycle.Group) error {
		s := hostinit.New(cfg, g)
		l, err := hostinit.Listen(ctx, socketPath())
		if err != nil {
			return err
		}
		srv := &http.Server{Handler: s.Handler(), ReadHeaderTimeout: 10 * time.Second}
		g.Go("control", lifecycle.ServeHTTP(srv, l, 5*time.Second))
		s.Boot(ctx)
		return nil
	}, func(context.Context) error { return journal.Close() })
}
