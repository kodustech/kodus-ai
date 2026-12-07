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

// scripts/runtime/openbao-apply-roles.sh on a store that was not
// self-initialized (OpenBao in dev mode, root token): run twice, it leaves the
// API and the hub able to log in, and the hub able to mint a claim token for
// an environment credential (a runtime-binding-* policy).
func TestApplyRolesOnAnExistingStore(t *testing.T) {
	if _, err := exec.LookPath("docker"); err != nil {
		t.Skip("docker is required")
	}
	for _, tool := range []string{"curl", "python3"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skip(tool + " is required")
		}
	}
	name := "bao-apply-" + RandomHex(t, 4)
	root := RandomHex(t, 16)
	docker(t, "run", "-d", "--name", name, "-p", "127.0.0.1::8200", Image, "server", "-dev", "-dev-root-token-id="+root, "-dev-listen-address=0.0.0.0:8200")
	t.Cleanup(func() { _ = exec.CommandContext(context.Background(), "docker", "rm", "-f", name).Run() })
	port := docker(t, "port", name, "8200/tcp")
	b := newBao(nil, t.TempDir(), "")
	b.Address = "http://127.0.0.1:" + port[strings.LastIndex(port, ":")+1:]
	WaitFor(t, 30*time.Second, func() bool { s, _ := b.Call(t, "", "GET", "/v1/sys/health", nil); return s == 200 })
	for _, f := range []string{"api-role-id", "api-secret-id", "hub-role-id", "hub-secret-id"} {
		if err := os.WriteFile(filepath.Join(b.Dir, f), []byte(RandomHex(t, 24)), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	script := filepath.Join(RepoRoot(), "scripts", "runtime", "openbao-apply-roles.sh")
	for run := 1; run <= 2; run++ {
		cmd := exec.CommandContext(context.Background(), "bash", script, b.Address, "/dev/null", b.Dir)
		cmd.Env = append(os.Environ(), "BAO_TOKEN="+root)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("run %d: %v: %s", run, err, out)
		}
		if strings.Contains(string(out), root) {
			t.Fatal("the script printed the token")
		}
	}
	b.Login(t, "api")
	hub := b.Login(t, "hub")
	policy := "runtime-binding-" + RandomHex(t, 8)
	if s, _ := b.Call(t, hub, "PUT", "/v1/sys/policies/acl/"+policy, map[string]any{"policy": `path "runtime-kv/data/runtime/org-a/env-1/ref-v1" { capabilities = ["read"] }`}); s != 204 && s != 200 {
		t.Fatalf("hub binding policy write: %d", s)
	}
	if s, _ := b.Call(t, hub, "POST", "/v1/auth/token/create/runtime-claim", map[string]any{"policies": []string{policy}, "ttl": "5m", "no_default_policy": true, "renewable": false}); s != 200 {
		t.Fatalf("hub binding token create: %d", s)
	}
}
