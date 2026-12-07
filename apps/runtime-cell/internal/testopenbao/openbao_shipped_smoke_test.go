//go:build dockersmoke

package testopenbao

import (
	"context"
	"crypto/rand"
	"encoding/json"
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

// haStatus is what bao status says about HA in the container.
func haStatus(t *testing.T, b *Bao, test []string) (enabled, active bool) {
	t.Helper()
	args := append(append([]string{"exec", b.Name}, test[1:]...), "-format=json")
	out, _ := exec.CommandContext(context.Background(), "docker", args...).Output()
	var st struct {
		HAEnabled bool `json:"ha_enabled"`
		IsSelf    bool `json:"is_self"`
	}
	_ = json.Unmarshal(out, &st)
	return st.HAEnabled, st.IsSelf
}

// HA on the shipped config (postgresql, ha_enabled): a second node on the same
// database is a standby that is healthy and forwards requests, and takes over
// when the active node stops, within the lock's TTL.
func TestOpenBaoHAAsShipped(t *testing.T) {
	test := shippedService(t).Healthcheck.Test
	active := Start(t)
	if enabled, self := haStatus(t, active, test); !enabled || !self {
		t.Fatalf("first node: ha_enabled=%v active=%v", enabled, self)
	}
	standby := active.Standby(t)
	WaitFor(t, 60*time.Second, func() bool { enabled, self := haStatus(t, standby, test); return enabled && !self })
	if code := probe(t, standby, test); code != 0 {
		t.Fatalf("a standby is unsealed, so healthy; the probe exited %d", code)
	}
	standby.Login(t, "hub") // forwarded to the active node

	start := time.Now()
	docker(t, "stop", "-t", "5", active.Name)
	WaitFor(t, 45*time.Second, func() bool { _, self := haStatus(t, standby, test); return self })
	t.Logf("the standby became active %s after the active node stopped", time.Since(start).Round(time.Second))
	standby.Login(t, "api")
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

// opsScript runs one of the operator scripts as the break-glass AppRole of b.
func opsScript(t *testing.T, b *Bao, script string, args ...string) string {
	t.Helper()
	cmd := exec.CommandContext(context.Background(), "bash", append([]string{filepath.Join(RepoRoot(), "scripts", "runtime", script), b.Address, filepath.Join(b.Dir, "ca.pem")}, args...)...)
	cmd.Env = append(os.Environ(), "BAO_OPS_ADMIN_DIR="+b.Dir, "BAO_TOKEN=")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("%s %v: %v: %s", script, args, err, out)
	}
	for _, f := range RoleFileNames {
		if raw, _ := os.ReadFile(filepath.Join(b.Dir, f)); len(raw) > 0 && strings.Contains(string(out), string(raw)) {
			t.Fatalf("%s printed %s", script, f)
		}
	}
	return string(out)
}

func loginStatus(t *testing.T, b *Bao, role, secretFile string) int {
	t.Helper()
	roleID, _ := os.ReadFile(filepath.Join(b.Dir, role+"-role-id"))
	secretID, _ := os.ReadFile(secretFile)
	status, _ := b.Call(t, "", "POST", "/v1/auth/approle/login", map[string]any{"role_id": string(roleID), "secret_id": string(secretID)})
	return status
}

// The break-glass path on a self-initialized store (no root token, no
// recovery key): the ops-admin AppRole initialize.hcl creates runs
// apply-roles and rotates secret ids, and reads no org secret.
func TestOpsAdminOnASelfInitializedStore(t *testing.T) {
	b := Start(t)
	api := b.Login(t, "api")
	if status := b.WriteSecret(t, api, "org-a", "npm", "synthetic-ops-value", []string{"npm.corp.example"}); status != 200 {
		t.Fatalf("api write: %d", status)
	}

	t.Run("it reads no secret and cannot widen what it holds", func(t *testing.T) {
		ops := b.Login(t, "ops-admin")
		for _, c := range []struct{ method, path string }{
			{"GET", "/v1/runtime-kv/data/orgs/org-a/secrets/npm"},
			{"LIST", "/v1/runtime-kv/metadata/orgs"},
			{"PUT", "/v1/sys/policies/acl/kodus-runtime-ops-admin"},
			{"PUT", "/v1/sys/policies/acl/runtime-org-org-a"},
			{"POST", "/v1/auth/token/create"},
			{"POST", "/v1/auth/approle/role/kodus-runtime-ops-admin"},
			{"PUT", "/v1/sys/generate-root/attempt"},
		} {
			if status, out := b.Call(t, ops, c.method, c.path, map[string]any{"policy": `path "*" { capabilities = ["read"] }`}); status != 403 && status != 405 || strings.Contains(stringify(out), "synthetic-ops-value") {
				t.Errorf("%s %s: %d", c.method, c.path, status)
			}
		}
		_, out := b.Call(t, "", "POST", "/v1/auth/approle/login", b.loginBody(t, "ops-admin"))
		auth, _ := out["auth"].(map[string]any)
		if lease, _ := auth["lease_duration"].(float64); lease <= 0 || lease > 15*60 {
			t.Errorf("ops-admin token lease %vs, want at most 15 minutes", lease)
		}
	})

	t.Run("apply-roles runs as ops-admin, twice", func(t *testing.T) {
		opsScript(t, b, "openbao-apply-roles.sh", b.Dir)
		opsScript(t, b, "openbao-apply-roles.sh", b.Dir)
		b.Login(t, "hub")
	})

	for _, who := range []string{"hub", "ops-admin"} {
		t.Run("rotates the "+who+" secret id without a gap", func(t *testing.T) {
			current := filepath.Join(b.Dir, who+"-secret-id")
			next := current + ".new"
			opsScript(t, b, "openbao-rotate-secret-id.sh", who, b.Dir, "start")
			if loginStatus(t, b, who, current) != 200 || loginStatus(t, b, who, next) != 200 {
				t.Fatal("both secret ids must log in between start and finish")
			}
			if err := os.Rename(next, current+".old"); err != nil {
				t.Fatal(err)
			}
			if err := os.Rename(current, next); err != nil { // swap: the new one is now the client's file
				t.Fatal(err)
			}
			if err := os.Rename(current+".old", current); err != nil {
				t.Fatal(err)
			}
			old := next // holds the old value after the swap
			opsScript(t, b, "openbao-rotate-secret-id.sh", who, b.Dir, "finish")
			if loginStatus(t, b, who, current) != 200 {
				t.Error("the new secret id stopped logging in")
			}
			if s := loginStatus(t, b, who, old); s == 200 {
				t.Error("the old secret id still logs in after finish")
			}
		})
	}
}

// BAO_OPS_ADMIN_CIDRS binds the break-glass AppRole's secret id and tokens to
// those addresses: from anywhere else, its login is refused.
func TestOpsAdminBoundToCIDRs(t *testing.T) {
	b := StartWith(t, "BAO_OPS_ADMIN_CIDRS=192.0.2.0/24")
	if status := loginStatus(t, b, "ops-admin", filepath.Join(b.Dir, "ops-admin-secret-id")); status == 200 {
		t.Fatal("ops-admin logged in from outside BAO_OPS_ADMIN_CIDRS")
	}
	b.Login(t, "hub")
}

func stringify(v any) string {
	raw, _ := json.Marshal(v)
	return string(raw)
}
