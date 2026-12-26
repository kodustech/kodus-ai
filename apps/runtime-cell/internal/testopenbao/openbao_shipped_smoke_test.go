//go:build dockersmoke

package testopenbao

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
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

// Every audit block released so far, by the version that first had it. OpenBao does not unseal when a device of its
// store has other options than the config's device of the same name, so an upgrade has to start on each of them.
var releasedAudits = map[string]string{
	"2.2.21": `audit "file" "to-stdout" {
  description = "OpenBao audit log"
  options = {
    file_path = "stdout"
  }
}`,
	"2.2.29": `audit "file" "to-stdout" {
  description = "OpenBao audit log"
  options = {
    file_path     = "stdout"
    hmac_accessor = "false"
  }
}`,
}

func TestOpenBaoConfigOpensAStoreOfAnEarlierRelease(t *testing.T) {
	shipped := filepath.Join(RepoRoot(), "docker", "openbao", "config")
	server, err := os.ReadFile(filepath.Join(shipped, "openbao.hcl"))
	if err != nil {
		t.Fatal(err)
	}
	initialize, err := os.ReadFile(filepath.Join(shipped, "initialize.hcl"))
	if err != nil {
		t.Fatal(err)
	}
	block := regexp.MustCompile(`(?s)\naudit "file" .*?\n}`)
	if n := len(block.FindAll(server, -1)); n != 1 {
		t.Fatalf("openbao.hcl has %d audit blocks, want 1", n)
	}
	for release, audit := range releasedAudits {
		t.Run(release, func(t *testing.T) {
			t.Parallel()
			dir := t.TempDir()
			write := func(name string, body []byte) {
				if err := os.WriteFile(filepath.Join(dir, name), body, 0o600); err != nil {
					t.Fatal(err)
				}
			}
			write("initialize.hcl", initialize)
			write("openbao.hcl", block.ReplaceAllLiteral(server, []byte("\n"+audit)))
			b := StartWithOptions(t, Options{ConfigDir: dir})

			write("openbao.hcl", server)
			b.Restart(t) // fails when the store stays sealed
			if status := b.WriteSecret(t, b.Login(t, "api"), "org-upgrade", "s1", "after the upgrade", nil); status != http.StatusOK {
				t.Fatalf("the API's secret write answered %d after the upgrade", status)
			}
			// The log still names the accessor a session is ended with.
			_, login := b.Call(t, "", http.MethodPost, "/v1/auth/approle/login", b.loginBody(t, "hub"))
			auth, _ := login["auth"].(map[string]any)
			accessor, _ := auth["accessor"].(string)
			if accessor == "" {
				t.Fatal("the hub's login gave no accessor")
			}
			if logs := docker(t, "logs", b.Name); !strings.Contains(logs, accessor) {
				t.Error("the audit log does not name the token accessor after the upgrade")
			}
		})
	}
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
// self-initialized (OpenBao in dev mode, root token) and still holds the old
// per-org model (a runtime-claim token role with the runtime-org-* /
// runtime-binding-* glob, and policies the hub wrote under those names): run
// twice, it leaves the API and the hub able to log in, the hub able to mint a
// claim token for an environment credential with the static claim policy,
// the glob emptied, and the legacy policies gone.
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
	// The old model, as a store from before the static claim policies holds it.
	if s, _ := b.Call(t, root, "POST", "/v1/auth/token/roles/runtime-claim", map[string]any{"orphan": true, "renewable": false, "allowed_policies_glob": []string{"runtime-org-*", "runtime-binding-*"}}); s != 204 && s != 200 {
		t.Fatalf("old token role: %d", s)
	}
	legacy := []string{"runtime-org-org-a", "runtime-binding-" + RandomHex(t, 8)}
	for _, p := range legacy {
		if s, _ := b.Call(t, root, "PUT", "/v1/sys/policies/acl/"+p, map[string]any{"policy": `path "runtime-kv/data/orgs/org-a/secrets/*" { capabilities = ["read"] }`}); s != 204 && s != 200 {
			t.Fatalf("legacy policy %s: %d", p, s)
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
		want := map[int]string{1: "2 legacy policies removed", 2: "0 legacy policies removed"}[run]
		if !strings.Contains(string(out), want) {
			t.Fatalf("run %d: want %q in %s", run, want, out)
		}
	}
	for _, p := range legacy {
		if s, _ := b.Call(t, root, "GET", "/v1/sys/policies/acl/"+p, nil); s != 404 {
			t.Errorf("legacy policy %s still there: %d", p, s)
		}
	}
	_, role := b.Call(t, root, "GET", "/v1/auth/token/roles/runtime-claim", nil)
	data, _ := role["data"].(map[string]any)
	if glob, _ := data["allowed_policies_glob"].([]any); len(glob) != 0 {
		t.Errorf("allowed_policies_glob still %v", glob)
	}
	b.Login(t, "api")
	hub := b.Login(t, "hub")
	b.MintBindingToken(t, "org-a", "env-1", []string{"00000000-aaaa-4aaa-aaaa-aaaaaaaaaaaa-v1"}, 5*time.Minute)
	b.MintClaimToken(t, "org-a", 5*time.Minute)
	// The old model's per-binding policy is no longer a token the hub can mint, nor one it can write.
	if s, _ := b.Call(t, hub, "POST", "/v1/auth/token/create/runtime-claim", map[string]any{"policies": []string{legacy[1]}, "ttl": "5m", "no_default_policy": true, "renewable": false}); s == 200 {
		t.Fatal("the token role still allows a runtime-binding-* policy")
	}
	if s, _ := b.Call(t, hub, "PUT", "/v1/sys/policies/acl/"+legacy[1], map[string]any{"policy": `path "*" { capabilities = ["read"] }`}); s != 403 {
		t.Fatalf("hub policy write: %d, want 403", s)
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
// apply-roles, rotates secret ids, revokes a leaked token or secret id by its
// accessor, and reads no org secret.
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

	t.Run("revokes a leaked claim token by its accessor", func(t *testing.T) {
		c := b.MintClaimToken(t, "org-a", 5*time.Minute)
		if s, _ := b.Call(t, c.Token, "GET", "/v1/runtime-kv/data/orgs/org-a/secrets/npm", nil); s != 200 {
			t.Fatalf("claim token read before the revoke: %d", s)
		}
		opsScript(t, b, "openbao-revoke.sh", "token", c.Accessor)
		if s, _ := b.Call(t, c.Token, "GET", "/v1/runtime-kv/data/orgs/org-a/secrets/npm", nil); s != 403 {
			t.Fatalf("claim token read after the revoke: %d, want 403", s)
		}
		opsScript(t, b, "openbao-revoke.sh", "token", c.Accessor) // already gone: still a success
	})

	t.Run("destroys one leaked secret id by its accessor", func(t *testing.T) {
		ops := b.Login(t, "ops-admin")
		leaked := RandomHex(t, 24)
		status, out := b.Call(t, ops, "POST", "/v1/auth/approle/role/kodus-runtime-api/custom-secret-id", map[string]any{"secret_id": leaked})
		data, _ := out["data"].(map[string]any)
		accessor, _ := data["secret_id_accessor"].(string)
		if status != 200 || accessor == "" {
			t.Fatalf("register: %d", status)
		}
		file := filepath.Join(t.TempDir(), "leaked")
		if err := os.WriteFile(file, []byte(leaked), 0o600); err != nil {
			t.Fatal(err)
		}
		if loginStatus(t, b, "api", file) != 200 {
			t.Fatal("the extra secret id does not log in")
		}
		opsScript(t, b, "openbao-revoke.sh", "secret-id", "api", accessor)
		if loginStatus(t, b, "api", file) == 200 {
			t.Error("the destroyed secret id still logs in")
		}
		b.Login(t, "api")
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
