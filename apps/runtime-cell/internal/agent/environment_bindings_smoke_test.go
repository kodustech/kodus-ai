//go:build dockersmoke

package agent

import (
	"context"
	"crypto/sha256"
	"fmt"
	"log/slog"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/agent/claims"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/dockercli"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/injector"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/kodyexec"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/policy"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/testopenbao"
)

// Real OpenBao KV, two separate runner containers, and the Docker process-launch path used by dockergvisor.
func TestRotatedCredentialOnTwoLiveShards(t *testing.T) {
	bao, ok := testopenbao.Env(t)
	if !ok {
		bao = testopenbao.Start(t)
	}
	org, environment := "fixture-"+testopenbao.RandomHex(t, 6), "app"
	ref := "fa63c914-7ef9-401c-a27f-36e321448d52"
	api, hub := bao.Login(t, "api"), bao.Login(t, "hub")
	scope := injector.SecretScope{OrganizationID: org, EnvironmentID: environment}
	var rotated string
	for _, version := range []int{1, 2} {
		id := fmt.Sprintf("%s-v%d", ref, version)
		rotated = testopenbao.RandomHex(t, 18)
		status, _ := bao.Call(t, api, "POST", "/v1/runtime-kv/data/runtime/"+org+"/"+environment+"/"+id, map[string]any{"options": map[string]int{"cas": 0}, "data": map[string]string{"organizationId": org, "environmentId": environment, "secretId": id, "expiresAt": "2099-01-01T00:00:00Z", "value": rotated}})
		if status != 200 {
			t.Fatalf("vault write: %d", status)
		}
	}
	name := "runtime-binding-" + testopenbao.RandomHex(t, 12)
	path := fmt.Sprintf("runtime-kv/data/runtime/%s/%s/%s-v2", org, environment, ref)
	if status, _ := bao.Call(t, hub, "PUT", "/v1/sys/policies/acl/"+name, map[string]string{"policy": fmt.Sprintf("path %q { capabilities = [\"read\"] }", path)}); status != 204 && status != 200 {
		t.Fatalf("policy: %d", status)
	}
	a := Agent{cfg: Config{BindingReader: func(ctx context.Context, org, env, id, token string) (string, error) {
		r, err := injector.NewOpenBaoReader(injector.OpenBaoReaderConfig{Address: bao.Address, Mount: "runtime-kv", Scope: scope, Roots: bao.Roots, Token: func(context.Context) (string, error) { return token, nil }})
		if err != nil {
			return "", err
		}
		defer r.CloseIdleConnections()
		record, err := r.ReadVersion(ctx, injector.SecretVersionRef{Scope: injector.SecretScope{OrganizationID: org, EnvironmentID: env}, ID: id, Version: 1})
		return record.Value, err
	}}}
	for _, shard := range []string{"one", "two"} {
		status, body := bao.Call(t, hub, "POST", "/v1/auth/token/create/runtime-claim", map[string]any{"policies": []string{name}, "ttl": "120s", "no_default_policy": true})
		if status != 200 {
			t.Fatalf("mint: %d", status)
		}
		grant := protocol.ClaimAcquireBodyEnvironmentBindingsItem{Consumer: "suite", Name: "TEST_PASSWORD", Ref: ref, Version: 2}
		c := claims.New(shard, protocol.ClaimAcquireBody{OrgID: org, EnvironmentID: environment, Consumer: protocol.ConsumerSuite, EnvironmentBindings: []protocol.ClaimAcquireBodyEnvironmentBindingsItem{grant}}, slog.Default(), time.Now())
		c.BindingToken = policy.SecretToken(body["auth"].(map[string]any)["client_token"].(string))
		c.MarkReady(time.Now(), nil)
		idRaw, err := exec.Command("docker", "run", "-d", "--rm", "--network", "none", "postgres:18", "sleep", "90").Output()
		if err != nil {
			t.Fatal("could not start test runner:", err)
		}
		id := strings.TrimSpace(string(idRaw))
		t.Cleanup(func() { _ = exec.Command("docker", "rm", "-f", id).Run() })
		req := kodyexec.Request{Command: "printf %s \"$TEST_PASSWORD\" | sha256sum", TimeoutMs: 5000}
		if err := a.suiteBindingEnv(context.Background(), c, &req); err != nil {
			t.Fatal("credential unavailable:", err)
		}
		target := dockercli.ExecSpec{Container: id, Env: req.Env}
		if strings.Contains(strings.Join(dockercli.ExecArgs(target, req), " "), rotated) {
			t.Fatal("credential in process arguments")
		}
		result := (dockercli.CLI{}).Exec(context.Background(), target, req, req)
		if result.ExitCode != 0 || !strings.HasPrefix(result.Stdout, fmt.Sprintf("%x", sha256.Sum256([]byte(rotated)))) {
			t.Fatalf("runner did not receive the pinned version, exit %d", result.ExitCode)
		}
	}
}
