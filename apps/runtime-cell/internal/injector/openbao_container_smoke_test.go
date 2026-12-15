//go:build dockersmoke

package injector

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/testopenbao"
)

type baoContainer struct{ *testopenbao.Bao }

func startOpenBao(t *testing.T) *baoContainer { return &baoContainer{testopenbao.Start(t)} }

func (b *baoContainer) login(t *testing.T, role string) string { return b.Login(t, role) }

func (b *baoContainer) call(t *testing.T, token, method, path string, body any) (int, map[string]any) {
	return b.Call(t, token, method, path, body)
}

func (b *baoContainer) writeSecret(t *testing.T, token, org, id, value string, hosts []string) int {
	return b.WriteSecret(t, token, org, id, value, hosts)
}

// injectorStore is the injector's store holding the token the hub minted for a
// claim of org (the cell has no standing identity on the shared OpenBao).
func (b *baoContainer) injectorStore(t *testing.T, org string) *OpenBaoSecrets {
	t.Helper()
	claim := b.MintClaimToken(t, org, time.Hour)
	store, err := NewOpenBaoSecrets(OpenBaoSecretsConfig{Address: b.Address, Mount: testopenbao.Mount, Roots: b.Roots, Token: func(context.Context) (string, error) { return claim.Token, nil }})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(store.CloseIdleConnections)
	return store
}

func TestOpenBaoAsShippedHoldsOrgSecretsForTheInjector(t *testing.T) {
	b := startOpenBao(t)
	api := b.login(t, "api")
	injectorToken := b.MintClaimToken(t, "org-a", time.Hour).Token
	if status := b.writeSecret(t, api, "org-a", "npm", npmValue, []string{npmHost}); status != http.StatusOK {
		t.Fatalf("api write: %d", status)
	}
	if status := b.writeSecret(t, api, "org-a", "payments", apiValue, []string{apiHost}); status != http.StatusOK {
		t.Fatalf("api write: %d", status)
	}

	t.Run("the API's policy cannot read a value back", func(t *testing.T) {
		for _, path := range []string{"/v1/runtime-kv/data/orgs/org-a/secrets/npm", "/v1/runtime-kv/metadata/orgs/org-a/secrets/npm", "/v1/runtime-kv/data/orgs/org-a/secrets/npm?version=1"} {
			if status, out := b.call(t, api, http.MethodGet, path, nil); status != http.StatusForbidden || strings.Contains(stringify(out), npmValue) {
				t.Errorf("GET %s: %d", path, status)
			}
		}
		if status, _ := b.call(t, api, "LIST", "/v1/runtime-kv/metadata/orgs/org-a/secrets", nil); status != http.StatusForbidden {
			t.Errorf("LIST: %d", status)
		}
	})

	t.Run("a claim token for one org reads nothing of another org's secrets", func(t *testing.T) {
		if status := b.writeSecret(t, api, "org-b", "npm", "org-b-synthetic-value", []string{npmHost}); status != http.StatusOK {
			t.Fatalf("api write: %d", status)
		}
		orgA := b.MintClaimToken(t, "org-a", time.Hour)
		if status, out := b.call(t, orgA.Token, http.MethodGet, "/v1/runtime-kv/data/orgs/org-b/secrets/npm", nil); status != http.StatusForbidden || strings.Contains(stringify(out), "org-b-synthetic-value") {
			t.Errorf("org A's token read org B's path: %d", status)
		}
		if status, _ := b.call(t, orgA.Token, http.MethodGet, "/v1/runtime-kv/data/orgs/org-a/secrets/npm", nil); status != http.StatusOK {
			t.Errorf("org A's token cannot read its own org: %d", status)
		}
		// Not a prefix match either: an org id that starts with this one's.
		if status := b.writeSecret(t, api, "org-ab", "npm", "org-ab-synthetic-value", []string{npmHost}); status != http.StatusOK {
			t.Fatalf("api write: %d", status)
		}
		if status, _ := b.call(t, orgA.Token, http.MethodGet, "/v1/runtime-kv/data/orgs/org-ab/secrets/npm", nil); status != http.StatusForbidden {
			t.Errorf("org A's token read a path of an org whose id it prefixes: %d", status)
		}
		if _, err := b.injectorStore(t, "org-a").Secret(context.Background(), "org-b", "npm"); !errors.Is(err, ErrVaultDenied) {
			t.Errorf("the injector's store with org A's token read org B: %v", err)
		}
	})

	t.Run("a claim token cannot write, list, mint or read policies", func(t *testing.T) {
		tok := b.MintClaimToken(t, "org-a", time.Hour).Token
		for _, c := range []struct{ method, path string }{
			{http.MethodPost, "/v1/auth/token/create"},
			{http.MethodPut, "/v1/sys/policies/acl/" + testopenbao.ClaimOrgPolicy},
			{http.MethodGet, "/v1/sys/policies/acl/" + testopenbao.ClaimEnvironmentPolicy},
			{http.MethodPost, "/v1/identity/entity"},
			{"LIST", "/v1/runtime-kv/metadata/orgs/org-a/secrets"},
			{http.MethodPost, "/v1/auth/token/renew-self"},
		} {
			if status, _ := b.call(t, tok, c.method, c.path, map[string]any{}); status != http.StatusForbidden {
				t.Errorf("%s %s: %d", c.method, c.path, status)
			}
		}
	})

	t.Run("the hub's identity reads no secret and writes none", func(t *testing.T) {
		hub := b.login(t, "hub")
		if status, _ := b.call(t, hub, http.MethodGet, "/v1/runtime-kv/data/orgs/org-a/secrets/npm", nil); status != http.StatusForbidden {
			t.Errorf("hub read: %d", status)
		}
		if status := b.writeSecret(t, hub, "org-a", "npm", "x", nil); status != http.StatusForbidden {
			t.Errorf("hub write: %d", status)
		}
		// It cannot mint outside the runtime-claim role's policies either.
		status, _ := b.call(t, hub, http.MethodPost, "/v1/auth/token/create/runtime-claim", map[string]any{"policies": []string{"kodus-runtime-api"}})
		if status == http.StatusOK {
			t.Error("the hub minted a token with a policy outside the claim policies")
		}
		// A stolen hub credential writes no policy: not a new one, not the claim policies, not its own.
		for _, name := range []string{"runtime-org-org-x", "runtime-binding-x", testopenbao.ClaimOrgPolicy, "kodus-runtime-hub"} {
			if status, _ := b.call(t, hub, http.MethodPut, "/v1/sys/policies/acl/"+name, map[string]any{"policy": `path "*" { capabilities = ["sudo", "read", "update", "create", "delete", "list"] }`}); status != http.StatusForbidden {
				t.Errorf("hub policy write %s: %d", name, status)
			}
		}
		// Nor gives an entity a policy, touches an entity outside runtime-claim-*, or aliases one on another mount.
		for _, c := range []map[string]any{
			{"name": "runtime-claim-x", "policies": []string{"kodus-runtime-api"}},
			{"name": "runtime-claim-x", "disabled": true},
			{"name": "kodus-runtime-api", "metadata": map[string]string{"org": "org-a"}},
		} {
			if status, _ := b.call(t, hub, http.MethodPost, "/v1/identity/entity", c); status != http.StatusForbidden {
				t.Errorf("hub entity write %v: %d", c, status)
			}
		}
		if status, _ := b.call(t, hub, http.MethodPost, "/v1/identity/entity-alias", map[string]any{"name": "runtime-claim-x", "canonical_id": "x", "mount_accessor": "auth_approle_x"}); status != http.StatusForbidden {
			t.Errorf("hub alias on another mount: %d", status)
		}
		// Nor binds a claim token to an entity outside runtime-claim-*.
		if status, _ := b.call(t, hub, http.MethodPost, "/v1/auth/token/create/runtime-claim", map[string]any{"policies": []string{testopenbao.ClaimOrgPolicy}, "entity_alias": "other"}); status == http.StatusOK {
			t.Error("the hub minted a token bound to an entity outside runtime-claim-*")
		}
		status, _ = b.call(t, hub, http.MethodPost, "/v1/auth/token/create", map[string]any{"policies": []string{"kodus-runtime-hub"}})
		if status != http.StatusForbidden {
			t.Errorf("hub create without the role: %d", status)
		}
	})

	t.Run("a claim token is an orphan, not renewable, with the ttl the hub asked", func(t *testing.T) {
		tok := b.MintClaimToken(t, "org-a", 125*time.Minute)
		status, out := b.call(t, b.login(t, "hub"), http.MethodPost, "/v1/auth/token/lookup-accessor", map[string]any{"accessor": tok.Accessor})
		data, _ := out["data"].(map[string]any)
		if status != http.StatusOK || data == nil {
			t.Fatalf("lookup-accessor: %d", status)
		}
		if data["orphan"] != true || data["renewable"] != false || data["num_uses"] != float64(0) || data["type"] != "service" {
			t.Errorf("shape: orphan=%v renewable=%v num_uses=%v type=%v", data["orphan"], data["renewable"], data["num_uses"], data["type"])
		}
		if policies, _ := data["policies"].([]any); len(policies) != 1 || policies[0] != testopenbao.ClaimOrgPolicy {
			t.Errorf("policies: %v", policies)
		}
		if ttl, _ := data["ttl"].(float64); ttl < 124*60 || ttl > 125*60 {
			t.Errorf("ttl: %v", data["ttl"])
		}
		if maxTTL, _ := data["explicit_max_ttl"].(float64); maxTTL != 125*60 {
			t.Errorf("explicit_max_ttl: %v", data["explicit_max_ttl"])
		}
	})

	t.Run("revoking the accessor ends the token at once", func(t *testing.T) {
		tok := b.MintClaimToken(t, "org-a", time.Hour)
		if status, _ := b.call(t, tok.Token, http.MethodGet, "/v1/runtime-kv/data/orgs/org-a/secrets/npm", nil); status != http.StatusOK {
			t.Fatalf("before the revoke: %d", status)
		}
		if status := b.RevokeClaimToken(t, tok); status != http.StatusNoContent && status != http.StatusOK {
			t.Fatalf("revoke: %d", status)
		}
		if status, _ := b.call(t, tok.Token, http.MethodGet, "/v1/runtime-kv/data/orgs/org-a/secrets/npm", nil); status != http.StatusForbidden {
			t.Errorf("after the revoke: %d", status)
		}
	})

	t.Run("the injector's policy cannot write", func(t *testing.T) {
		if status := b.writeSecret(t, injectorToken, "org-a", "npm", "overwritten", []string{"attacker.test"}); status != http.StatusForbidden {
			t.Errorf("write: %d", status)
		}
		if status, _ := b.call(t, injectorToken, http.MethodDelete, "/v1/runtime-kv/metadata/orgs/org-a/secrets/npm", nil); status != http.StatusForbidden {
			t.Errorf("delete: %d", status)
		}
		if got, err := b.injectorStore(t, "org-a").Secret(context.Background(), "org-a", "npm"); err != nil || got.Value != npmValue {
			t.Errorf("the value changed or vanished: %v", err)
		}
	})

	t.Run("a placeholder reaches an allowed host as the real value", func(t *testing.T) {
		r := newSecretRig(t, b.injectorStore(t, "org-a"))
		if status, body := r.do(t, http.MethodGet, "https://"+npmHost+"/pkg", http.Header{"Authorization": {"Bearer " + r.npm.Placeholder}}); status != http.StatusOK || strings.Contains(body, npmValue) {
			t.Fatalf("status %d", status)
		}
		if got := r.upstreamSaw(t).Header.Get("Authorization"); got != "Bearer "+npmValue {
			t.Fatal("the upstream did not receive the stored value")
		}
	})

	t.Run("a placeholder to another host is not swapped and alerts", func(t *testing.T) {
		r := newSecretRig(t, b.injectorStore(t, "org-a"))
		if status, _ := r.do(t, http.MethodGet, "https://"+apiHost+"/charge", http.Header{"Authorization": {"Bearer " + r.npm.Placeholder}}); status != http.StatusForbidden {
			t.Fatalf("status %d", status)
		}
		select {
		case a := <-r.alerts:
			if a.Kind != AlertCredentialExfiltration || a.Host != apiHost {
				t.Fatalf("alert %+v", a)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("no alert")
		}
		r.upstreamSawNothing(t)
	})

	t.Run("a deleted secret stops being injected", func(t *testing.T) {
		r := newSecretRig(t, b.injectorStore(t, "org-a"))
		header := http.Header{"Authorization": {"Bearer " + r.npm.Placeholder}}
		if status, _ := r.do(t, http.MethodGet, "https://"+npmHost+"/pkg", header); status != http.StatusOK {
			t.Fatalf("before the delete: %d", status)
		}
		r.upstreamSaw(t)
		if status, _ := b.call(t, api, http.MethodDelete, "/v1/runtime-kv/metadata/orgs/org-a/secrets/npm", nil); status != http.StatusNoContent {
			t.Fatalf("api delete: %d", status)
		}
		if status, _ := r.do(t, http.MethodGet, "https://"+npmHost+"/pkg", header); status != http.StatusForbidden {
			t.Fatalf("after the delete: %d", status)
		}
		r.upstreamSawNothing(t)
	})

	t.Run("a restart unseals itself from Postgres and keeps the secrets", func(t *testing.T) {
		b.Restart(t)
		if got, err := b.injectorStore(t, "org-a").Secret(context.Background(), "org-a", "payments"); err != nil || got.Value != apiValue {
			t.Fatalf("after restart: %v", err)
		}
	})
}

func stringify(v any) string {
	raw, _ := json.Marshal(v)
	return string(raw)
}

// TestHoldOpenBaoForExternalTests starts OpenBao as shipped and keeps it up
// for a test driven from another process (the TypeScript integration specs of
// the hub's token minting, libs/runtime/api/__tests__): it writes the address,
// the CA and the AppRoles' directory as JSON to KGR_HOLD_OPENBAO and returns
// when that file is removed. Skipped when the variable is unset.
func TestHoldOpenBaoForExternalTests(t *testing.T) {
	path := os.Getenv("KGR_HOLD_OPENBAO")
	if path == "" {
		t.Skip("KGR_HOLD_OPENBAO is not set")
	}
	b := startOpenBao(t)
	caPath := filepath.Join(b.Dir, "ca.pem")
	if _, err := os.Stat(caPath); err != nil {
		t.Fatalf("the CA file the test PKI writes moved: %v", err)
	}
	info, _ := json.Marshal(map[string]string{"addr": b.Address, "ca": caPath, "dir": b.Dir})
	if err := os.WriteFile(path, info, 0o600); err != nil {
		t.Fatal(err)
	}
	for {
		if _, err := os.Stat(path); err != nil {
			return
		}
		time.Sleep(500 * time.Millisecond)
	}
}
