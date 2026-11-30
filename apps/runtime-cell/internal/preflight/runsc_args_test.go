package preflight

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/dockercli"
)

// A runsc registration that carries a flag the cell does not set could open
// the sandbox to the host or the network: the check refuses it by name and
// prints nothing else of the configuration.
func TestRunscRuntimeArgsAreRefusedUnlessTheCellSetsThem(t *testing.T) {
	cases := []struct {
		name string
		args []string
		bad  string // the flag the message must name; "" = passes
	}{
		{"what the cell writes", []string{"--systemd-cgroup", "--oci-seccomp"}, ""},
		{"explicit true values", []string{"--systemd-cgroup=true", "--oci-seccomp=true"}, ""},
		{"no args", nil, ""},
		{"host network", []string{"--systemd-cgroup", "--network=host"}, "--network"},
		{"raw sockets", []string{"--net-raw"}, "--net-raw"},
		{"shared files", []string{"--file-access=shared"}, "--file-access"},
		{"shared mounts", []string{"--file-access-mounts=shared"}, "--file-access-mounts"},
		{"no overlay", []string{"--overlay2=none"}, "--overlay2"},
		{"host uds", []string{"--host-uds=all"}, "--host-uds"},
		{"allow family", []string{"--allow-flag-override"}, "--allow-flag-override"},
		{"testonly", []string{"--TESTONLY-unsafe-nonroot"}, "--TESTONLY-unsafe-nonroot"},
		{"unsafe family", []string{"--unsafe-thing=1"}, "--unsafe-thing"},
		{"nvproxy", []string{"--nvproxy"}, "--nvproxy"},
		{"tpuproxy", []string{"--tpuproxy=true"}, "--tpuproxy"},
		{"directfs", []string{"--directfs=false"}, "--directfs"},
		{"single dash", []string{"-network=host"}, "--network"},
		{"unknown flag", []string{"--some-future-flag=secret-value"}, "--some-future-flag"},
		{"seccomp turned off", []string{"--oci-seccomp=false"}, "--oci-seccomp"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			d := healthyDocker()
			d.info.Runtimes = map[string]dockercli.RuntimeInfo{"runsc": {Path: "/usr/local/bin/runsc", RuntimeArgs: c.args}}
			r := byName(CheckGVisor(context.Background(), d, gvisorSettings(), plenty))[NameRunsc]
			if c.bad == "" {
				if r.Status != OK {
					t.Fatalf("runsc %+v", r)
				}
				return
			}
			if r.Status != Fail || !strings.Contains(r.Reason, c.bad) {
				t.Fatalf("runsc %+v, want a failure naming %s", r, c.bad)
			}
			for _, leak := range []string{"secret-value", "=host", "=shared", "=none", "=all"} {
				if strings.Contains(r.Reason, leak) {
					t.Fatalf("the message prints a flag value (%s): %q", leak, r.Reason)
				}
			}
		})
	}
}

func TestRunscRuntimeArgsThatCannotBeReadFailClosed(t *testing.T) {
	d := healthyDocker()
	d.infoErr = errors.New("boom")
	r := byName(CheckGVisor(context.Background(), d, gvisorSettings(), plenty))[NameRunsc]
	if r.Status != Fail {
		t.Fatalf("runsc %+v", r)
	}
}
