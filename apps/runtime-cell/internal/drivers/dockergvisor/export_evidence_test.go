package dockergvisor

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/compose/sandbox"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/dockercli"
)

const dmesgSample = `2026-12-02T09:00:00,000000+00:00 oom-kill:constraint=CONSTRAINT_MEMCG old
2026-12-02T10:00:05,123456+00:00 eth0: link up
2026-12-02T10:00:06,123456+00:00 Memory cgroup out of memory: Killed process 4242 (registry) total-vm:1kB
2026-12-02T10:00:07,000000+00:00 oom_reaper: reaped process 4242 (registry), now anon-rss:0kB
not-a-timestamp Out of memory: Killed process 7 (x) token=ghp_abcdefghijklmnopqrstuvwxyz0123456789`

func TestKernelOOMLinesKeepsTheWindowAndTheOOMLinesOnly(t *testing.T) {
	since := time.Date(2026, 12, 2, 10, 0, 0, 0, time.UTC)
	got := kernelOOMLines([]byte(dmesgSample), since, 10)
	if len(got) != 3 {
		t.Fatalf("lines: %q", got)
	}
	for _, l := range got {
		if strings.Contains(l, "old") || strings.Contains(l, "link up") {
			t.Fatalf("outside the window or not OOM: %q", l)
		}
	}
	if n := len(kernelOOMLines([]byte(dmesgSample), since, 2)); n != 2 {
		t.Fatalf("bound: %d", n)
	}
}

func TestMemAvailableFrom(t *testing.T) {
	n, err := memAvailableFrom([]byte("MemTotal: 100 kB\nMemAvailable:    2048 kB\n"))
	if err != nil || n != 2048*1024 {
		t.Fatalf("%d %v", n, err)
	}
	if _, err := memAvailableFrom([]byte("MemTotal: 1 kB\n")); err == nil {
		t.Fatal("no MemAvailable read as a value")
	}
}

// A push the registry failed carries, in the build's error (what reaches the
// hub), the registry's log, the kernel's OOM lines redacted, and the memory
// the host had; a kernel log the cell cannot read says so.
func TestAnExportFailureCarriesItsEvidenceInTheError(t *testing.T) {
	for name, tc := range map[string]struct {
		kernel func(context.Context) ([]byte, error)
		want   []string
		not    []string
	}{
		"readable": {
			kernel: func(context.Context) ([]byte, error) {
				return []byte("Memory cgroup out of memory: Killed process 4242 (registry)\n" + dmesgSample), nil
			},
			want: []string{"kodus evidence: registry log: Killed", "kodus evidence: kernel: ", "Killed process 4242", "host memory available: 3.0 GB"},
			not:  []string{"ghp_abcdefghijklmnopqrstuvwxyz0123456789"},
		},
		"unreadable": {
			kernel: func(context.Context) ([]byte, error) { return nil, errors.New("dmesg: operation not permitted") },
			want:   []string{"kernel log unavailable: dmesg: operation not permitted"},
		},
	} {
		t.Run(name, func(t *testing.T) {
			d, docker := registryDriver(t)
			seedRegistry(t, d)
			h := d.hooksForTest()
			h.kernelLog = tc.kernel
			h.memAvailable = func() (int64, error) { return 3e9, nil }
			docker.buildOutput = strings.Split(exportFailure, "\n")
			docker.buildErr = &dockercli.ExitError{Command: "docker run", Code: 1, Stderr: "error: failed to solve"}
			docker.registryState = &dockercli.ContainerState{Status: "exited", ExitCode: 137, OOMKilled: true}
			docker.registryLog = "level=info msg=\"response completed\"\nKilled"
			build := sandbox.Build{Service: "api", Context: project(t), Dockerfile: "Dockerfile"}
			_, _, err := d.runBuild(context.Background(), machine("claim-pr1", bakeEnv), build, "kodus-build/pr1-api:claim", "net", "resolv", bakeSubnet, nil)
			if err == nil {
				t.Fatal("the build was taken")
			}
			for _, w := range tc.want {
				if !strings.Contains(err.Error(), w) {
					t.Fatalf("error lacks %q:\n%v", w, err)
				}
			}
			for _, n := range tc.not {
				if strings.Contains(err.Error(), n) {
					t.Fatalf("error carries %q", n)
				}
			}
		})
	}
}
