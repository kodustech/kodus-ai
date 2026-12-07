//go:build dockersmoke

package testopenbao

import (
	"context"
	"crypto/rand"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"go.yaml.in/yaml/v3"
)

// composeService is the runtime-openbao service of docker-compose.dev.yml,
// the reference the installer copies (docs/runtime/self-hosted.md).
type composeService struct {
	Init        bool     `yaml:"init"`
	CapAdd      []string `yaml:"cap_add"`
	Healthcheck struct {
		Test []string `yaml:"test"`
	} `yaml:"healthcheck"`
}

func shippedService(t *testing.T) composeService {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(RepoRoot(), "docker-compose.dev.yml"))
	if err != nil {
		t.Fatal(err)
	}
	var compose struct {
		Services map[string]composeService `yaml:"services"`
	}
	if err := yaml.Unmarshal(raw, &compose); err != nil {
		t.Fatal(err)
	}
	svc, ok := compose.Services["runtime-openbao"]
	if !ok {
		t.Fatal("docker-compose.dev.yml has no runtime-openbao service")
	}
	return svc
}

// probe runs the compose healthcheck in the container and returns its exit code.
func probe(t *testing.T, b *Bao, test []string) int {
	t.Helper()
	args := append([]string{"exec", b.Name}, test[1:]...)
	err := exec.CommandContext(context.Background(), "docker", args...).Run()
	var exit *exec.ExitError
	switch {
	case err == nil:
		return 0
	case errors.As(err, &exit):
		return exit.ExitCode()
	default:
		t.Fatalf("docker exec: %v", err)
		return -1
	}
}

// zombies are the defunct processes in the container.
func zombies(t *testing.T, b *Bao) []string {
	t.Helper()
	var out []string
	for _, line := range strings.Split(docker(t, "exec", b.Name, "ps", "-o", "stat,comm"), "\n")[1:] {
		if f := strings.Fields(line); len(f) == 2 && strings.HasPrefix(f[0], "Z") {
			out = append(out, f[1])
		}
	}
	return out
}

// The compose healthcheck: verified TLS, one process per probe (bao, as PID 1,
// reaps nothing: a helper a probe forks would stay a zombie), healthy only when
// unsealed. Start runs bao as PID 1 without an init on purpose: the probe must
// not depend on init: true to leave nothing behind.
func TestComposeHealthcheckOfOpenBaoAsShipped(t *testing.T) {
	svc := shippedService(t)
	test := svc.Healthcheck.Test
	if len(test) < 2 || test[0] != "CMD" {
		t.Fatalf("healthcheck must exec one program without a shell, got %q", test)
	}
	for _, arg := range test {
		if strings.Contains(arg, "no-check-certificate") || strings.Contains(arg, "skip-verify") || strings.Contains(arg, "insecure") {
			t.Fatalf("healthcheck must verify OpenBao's certificate, got %q", test)
		}
	}
	if !svc.Init {
		t.Error("runtime-openbao must keep init: true (the entrypoint override skips the image's own init)")
	}

	b := Start(t)
	for i := 0; i < 10; i++ {
		if code := probe(t, b, test); code != 0 {
			t.Fatalf("probe %d on an unsealed OpenBao exited %d", i, code)
		}
	}
	if z := zombies(t, b); len(z) > 0 {
		t.Fatalf("10 probes left %d zombies: %v", len(z), z)
	}

	t.Run("sealed is unhealthy", func(t *testing.T) {
		key := filepath.Join(b.Dir, "unseal.key")
		good, err := os.ReadFile(key)
		if err != nil {
			t.Fatal(err)
		}
		wrong := make([]byte, 32)
		_, _ = rand.Read(wrong)
		if err := os.WriteFile(key, wrong, 0o600); err != nil {
			t.Fatal(err)
		}
		// Another key than the one the barrier was sealed with: the static seal cannot unseal.
		docker(t, "restart", b.Name)
		WaitFor(t, 30*time.Second, func() bool { return probe(t, b, test) == 2 })
		if err := os.WriteFile(key, good, 0o600); err != nil {
			t.Fatal(err)
		}
		b.Restart(t)
		if code := probe(t, b, test); code != 0 {
			t.Fatalf("probe after the right key came back exited %d", code)
		}
	})
}
