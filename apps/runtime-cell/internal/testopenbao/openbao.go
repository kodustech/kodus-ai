// Package testopenbao runs OpenBao as Kodus ships it (the repository's
// docker/openbao config and policies, Postgres storage, static auto-unseal,
// the self-initialized AppRoles) in throwaway containers, for the dockersmoke
// tests of the injector and of the cell agent. It also takes an OpenBao
// started elsewhere (Env), so a test driven from the TypeScript side reads
// what the API wrote. Nothing here is production code.
package testopenbao

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/testpki"
)

// Image is the one docker-compose.dev.yml pins (runtime-openbao).
const Image = "openbao/openbao:2.7.3@sha256:ba4b133eb9586630024e71a617e66f37f29cc3534cdd46a6233e098ceded8dc9"

const postgresImage = "docker.io/pgvector/pgvector:pg16"

// Mount is the KV v2 mount the self-initialization creates.
const Mount = "runtime-kv"

// Bao is one OpenBao: its address, the CA its certificate chains to, and
// the directory of the AppRoles' role and secret ids (api-*, hub-*).
type Bao struct {
	Address string
	Roots   *x509.CertPool
	// Dir holds the files of RoleFileNames (api-*, hub-*, ops-admin-*), as
	// scripts/runtime/dev-openbao.sh writes them.
	Dir    string
	Name   string // the container's name; empty for one started elsewhere
	client *http.Client
	// node runs one more OpenBao on the same database (Start only): HA.
	node func(t testing.TB, name, alias string)
}

// RepoRoot is the repository's root, from this file's place in it.
func RepoRoot() string {
	_, file, _, _ := runtime.Caller(0)
	return filepath.Clean(filepath.Join(filepath.Dir(file), "..", "..", "..", ".."))
}

func docker(t testing.TB, args ...string) string {
	t.Helper()
	out, err := exec.CommandContext(context.Background(), "docker", args...).CombinedOutput()
	if err != nil {
		t.Fatalf("docker %s: %v: %s", args[0], err, strings.TrimSpace(string(out)))
	}
	return strings.TrimSpace(string(out))
}

// RandomHex is n random bytes in hex.
func RandomHex(t testing.TB, n int) string {
	t.Helper()
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	return hex.EncodeToString(b)
}

func newBao(roots *x509.CertPool, dir, name string, client ...tls.Certificate) *Bao {
	return &Bao{
		Roots: roots, Dir: dir, Name: name,
		client: &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: roots, Certificates: client}}},
	}
}

// Env is an OpenBao started elsewhere (scripts/runtime/dev-openbao.sh and
// its compose profile, or the TypeScript integration that drives a test):
// KGR_OPENBAO_ADDR, KGR_OPENBAO_CA_FILE and KGR_OPENBAO_DIR (the AppRoles'
// files). false when KGR_OPENBAO_ADDR is unset.
func Env(t testing.TB) (*Bao, bool) {
	t.Helper()
	addr := os.Getenv("KGR_OPENBAO_ADDR")
	if addr == "" {
		return nil, false
	}
	pem, err := os.ReadFile(os.Getenv("KGR_OPENBAO_CA_FILE"))
	if err != nil {
		t.Fatalf("KGR_OPENBAO_CA_FILE: %v", err)
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(pem) {
		t.Fatal("KGR_OPENBAO_CA_FILE holds no certificate")
	}
	b := newBao(roots, os.Getenv("KGR_OPENBAO_DIR"), "")
	b.Address = strings.TrimRight(addr, "/")
	return b, true
}

// Start runs OpenBao and its Postgres in throwaway containers, removed when
// the test ends; it skips the test without docker.
func Start(t testing.TB) *Bao { return StartWith(t) }

// StartWith is Start with extra environment for OpenBao (KEY=value), such as
// BAO_OPS_ADMIN_CIDRS.
func StartWith(t testing.TB, env ...string) *Bao { return StartWithOptions(t, Options{Env: env}) }

// Options of StartWithOptions.
type Options struct {
	Env []string
	// ClientCA (PEM) starts OpenBao with listener/mtls.hcl: 8200 answers only a
	// client certificate that chains to it. ClientCert is the one this Bao's
	// own calls (Call, Login, WriteSecret) present.
	ClientCA   []byte
	ClientCert tls.Certificate
	// ConfigDir replaces the repository's docker/openbao/config, for a store of an earlier release.
	ConfigDir string
}

// StartWithOptions is Start with Options.
func StartWithOptions(t testing.TB, o Options) *Bao {
	t.Helper()
	env := o.Env
	listener := "/openbao/listener/tls.hcl"
	config := o.ConfigDir
	if config == "" {
		config = filepath.Join(RepoRoot(), "docker", "openbao", "config")
	}
	if _, err := exec.LookPath("docker"); err != nil {
		t.Skip("docker is required")
	}
	root := RepoRoot()
	dir := t.TempDir()
	ca, err := testpki.NewCA("openbao-smoke")
	if err != nil {
		t.Fatal(err)
	}
	cert, err := ca.Issue("runtime-openbao", time.Hour, "runtime-openbao", "127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	if err := ca.WriteFiles(dir, "tls-", cert); err != nil {
		t.Fatal(err)
	}
	for from, to := range map[string]string{"tls-cert.pem": "tls.pem", "tls-key.pem": "tls.key"} {
		if err := os.Rename(filepath.Join(dir, from), filepath.Join(dir, to)); err != nil {
			t.Fatal(err)
		}
	}
	key := make([]byte, 32)
	_, _ = rand.Read(key)
	files := map[string][]byte{"unseal.key": key}
	if o.ClientCA != nil {
		files["client-ca.pem"] = o.ClientCA
		listener = "/openbao/listener/mtls.hcl"
	}
	for _, f := range RoleFileNames {
		files[f] = []byte(RandomHex(t, 24))
	}
	for f, b := range files {
		if err := os.WriteFile(filepath.Join(dir, f), b, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	suffix := RandomHex(t, 4)
	network, pg, bao := "bao-smoke-"+suffix, "bao-smoke-pg-"+suffix, "bao-smoke-"+suffix
	pgPassword := RandomHex(t, 16)
	docker(t, "network", "create", network)
	t.Cleanup(func() {
		_ = exec.CommandContext(context.Background(), "docker", "rm", "-f", bao, pg).Run()
		_ = exec.CommandContext(context.Background(), "docker", "network", "rm", network).Run()
	})
	// As the product Postgres: an admin runs create-database.sql, and OpenBao connects as the role it makes (not a superuser).
	docker(t, "run", "-d", "--name", pg, "--network", network, "-e", "POSTGRES_USER=kodus", "-e", "POSTGRES_PASSWORD="+RandomHex(t, 16), "-e", "POSTGRES_DB=kodus",
		"-v", filepath.Join(root, "docker", "openbao", "create-database.sql")+":/create-database.sql:ro", postgresImage)
	WaitFor(t, 60*time.Second, func() bool {
		return exec.CommandContext(context.Background(), "docker", "exec", pg, "pg_isready", "-h", "127.0.0.1", "-U", "kodus", "-d", "kodus").Run() == nil
	})
	WaitFor(t, 30*time.Second, func() bool {
		return exec.CommandContext(context.Background(), "docker", "exec", pg, "psql", "-h", "127.0.0.1", "-U", "kodus", "-d", "kodus", "-v", "ON_ERROR_STOP=1", "-v", "pw="+pgPassword, "-f", "/create-database.sql").Run() == nil
	})
	node := func(t testing.TB, name, alias string) {
		t.Helper()
		t.Cleanup(func() { _ = exec.CommandContext(context.Background(), "docker", "rm", "-f", name).Run() })
		args := []string{
			"run", "-d", "--name", name, "--network", network, "--network-alias", alias, "--ulimit", "core=0",
			// The host user, so the 0600 key files stay unreadable to anyone else.
			"--user", strconv.Itoa(os.Getuid()) + ":" + strconv.Itoa(os.Getgid()),
			"-p", "127.0.0.1::8200",
			"-e", "BAO_PG_CONNECTION_URL=postgres://openbao:" + pgPassword + "@" + pg + ":5432/kodus_openbao?sslmode=disable",
			"-e", "BAO_API_ADDR=https://" + alias + ":8200", "-e", "BAO_CLUSTER_ADDR=https://" + alias + ":8201",
		}
		for _, e := range env {
			args = append(args, "-e", e)
		}
		args = append(args,
			"-v", config+":/openbao/config:ro",
			"-v", filepath.Join(root, "docker", "openbao", "listener")+":/openbao/listener:ro",
			"-v", filepath.Join(root, "docker", "openbao", "seal")+":/openbao/seal:ro",
			"-v", filepath.Join(root, "docker", "openbao", "policies")+":/openbao/policies:ro",
			"-v", dir+":/openbao/secrets:ro",
			"--entrypoint", "bao", Image, "server", "-config=/openbao/config", "-config="+listener, "-config=/openbao/seal/static.hcl")
		docker(t, args...)
	}
	node(t, bao, "runtime-openbao")
	var client []tls.Certificate
	if o.ClientCA != nil {
		client = []tls.Certificate{o.ClientCert}
	}
	b := newBao(ca.Pool(), dir, bao, client...)
	b.node = node
	b.WaitReady(t)
	return b
}

// Standby runs a second OpenBao on the same database and network: with HA on,
// it is a standby of this one. Its Address is its own published port.
func (b *Bao) Standby(t testing.TB) *Bao {
	t.Helper()
	if b.node == nil {
		t.Fatal("Standby needs an OpenBao from Start")
	}
	name := b.Name + "-standby"
	b.node(t, name, "openbao-standby")
	s := newBao(b.Roots, b.Dir, name)
	s.client = b.client
	s.published(t)
	return s
}

// Exec runs a command in b's container and returns its combined output.
func Exec(t testing.TB, b *Bao, args ...string) ([]byte, error) {
	t.Helper()
	return exec.CommandContext(context.Background(), "docker", append([]string{"exec", b.Name}, args...)...).CombinedOutput()
}

// Restart restarts the container and waits for it to unseal itself.
func (b *Bao) Restart(t testing.TB) {
	t.Helper()
	docker(t, "restart", b.Name)
	b.WaitReady(t)
}

// published is the host port Docker gave 8200: it changes on a restart.
func (b *Bao) published(t testing.TB) {
	t.Helper()
	port := docker(t, "port", b.Name, "8200/tcp")
	b.Address = "https://127.0.0.1:" + port[strings.LastIndex(port, ":")+1:]
}

// WaitFor polls ok until it holds, failing the test after limit.
func WaitFor(t testing.TB, limit time.Duration, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(limit)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatal("timed out")
		}
		time.Sleep(200 * time.Millisecond)
	}
}

// WaitReady waits for the self-initialization to have created the hub's
// role, its last request: a login that works means the whole init ran.
func (b *Bao) WaitReady(t testing.TB) {
	t.Helper()
	if b.Name != "" {
		b.published(t)
	}
	WaitFor(t, 60*time.Second, func() bool {
		status, _ := b.Call(t, "", http.MethodPost, "/v1/auth/approle/login", b.loginBody(t, "hub"))
		return status == http.StatusOK
	})
}

// RoleFileNames are the AppRoles' id files initialize.hcl reads, as the
// installer (or scripts/runtime/dev-openbao.sh) writes them.
var RoleFileNames = []string{"api-role-id", "api-secret-id", "hub-role-id", "hub-secret-id", "ops-admin-role-id", "ops-admin-secret-id"}

// RoleFiles are the role id and secret id files of an AppRole (api, hub or ops-admin).
func (b *Bao) RoleFiles(role string) (roleID, secretID string) {
	return filepath.Join(b.Dir, role+"-role-id"), filepath.Join(b.Dir, role+"-secret-id")
}

func (b *Bao) loginBody(t testing.TB, role string) map[string]any {
	t.Helper()
	read := func(f string) string {
		raw, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		return string(raw)
	}
	roleID, secretID := b.RoleFiles(role)
	return map[string]any{"role_id": read(roleID), "secret_id": read(secretID)}
}

// Call sends one request with token (empty: none) and decodes the answer.
func (b *Bao) Call(t testing.TB, token, method, path string, body any) (int, map[string]any) {
	t.Helper()
	var in io.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		in = bytes.NewReader(raw)
	}
	req, _ := http.NewRequestWithContext(context.Background(), method, b.Address+path, in)
	if token != "" {
		req.Header.Set("X-Vault-Token", token)
	}
	resp, err := b.client.Do(req)
	if err != nil {
		return 0, nil
	}
	defer func() { _ = resp.Body.Close() }()
	var out map[string]any
	_ = json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&out)
	return resp.StatusCode, out
}

// Login is an AppRole login (api or hub); it returns the token.
func (b *Bao) Login(t testing.TB, role string) string {
	t.Helper()
	status, out := b.Call(t, "", http.MethodPost, "/v1/auth/approle/login", b.loginBody(t, role))
	auth, _ := out["auth"].(map[string]any)
	token, _ := auth["client_token"].(string)
	if status != http.StatusOK || token == "" {
		t.Fatalf("%s login: status %d", role, status)
	}
	return token
}

// WriteSecret is the API's write (libs/runtime/api/infrastructure/
// openbao-secret-vault.adapter.ts): the value and its hosts at
// <mount>/data/orgs/<org>/secrets/<id>, with the org and id the injector
// checks against the path.
func (b *Bao) WriteSecret(t testing.TB, token, org, id, value string, hosts []string) int {
	t.Helper()
	status, _ := b.Call(t, token, http.MethodPost, "/v1/"+Mount+"/data/orgs/"+org+"/secrets/"+id, map[string]any{"data": map[string]any{
		"value": value, "hosts": hosts, "organizationId": org, "secretId": id,
	}})
	return status
}

// ClaimToken is a token the hub minted for one claim, the way
// apps/runtime/src/hub/claims/claim-secret-tokens.ts does it: the hub's
// AppRole ensures the claim's identity entity (metadata only, aliased on the
// token mount) and creates the token through the runtime-claim role bound to
// it, with one of the two static claim policies. The hub writes no policy.
// Accessor revokes it (RevokeClaimToken).
type ClaimToken struct{ Token, Accessor string }

// The static claim policies (docker/openbao/policies).
const (
	ClaimOrgPolicy         = "kodus-runtime-claim-org"
	ClaimEnvironmentPolicy = "kodus-runtime-claim-environment"
)

// MintClaimToken is the hub's mint for org's secrets with the given TTL.
func (b *Bao) MintClaimToken(t testing.TB, org string, ttl time.Duration) ClaimToken {
	t.Helper()
	return b.mint(t, "runtime-claim-org-"+org, ClaimOrgPolicy, map[string]string{"org": org}, ttl)
}

// MintBindingToken is the hub's mint for environment credentials pinned to
// refs (each "<ref>-v<N>") of org's environment env.
func (b *Bao) MintBindingToken(t testing.TB, org, env string, refs []string, ttl time.Duration) ClaimToken {
	t.Helper()
	sorted := append([]string(nil), refs...)
	sort.Strings(sorted)
	meta := map[string]string{"org": org, "env": env}
	for i, r := range sorted {
		meta["ref_"+strconv.Itoa(i)] = r
	}
	sum := sha256.Sum256([]byte(org + "\x00" + env + "\x00" + strings.Join(sorted, "\x00")))
	return b.mint(t, "runtime-claim-env-"+hex.EncodeToString(sum[:]), ClaimEnvironmentPolicy, meta, ttl)
}

func (b *Bao) mint(t testing.TB, entity, policy string, metadata map[string]string, ttl time.Duration) ClaimToken {
	t.Helper()
	hub := b.Login(t, "hub")
	status, out := b.Call(t, hub, http.MethodGet, "/v1/sys/auth", nil)
	data, _ := out["data"].(map[string]any)
	tokenMount, _ := data["token/"].(map[string]any)
	accessor, _ := tokenMount["accessor"].(string)
	if status != http.StatusOK || accessor == "" {
		t.Fatalf("hub sys/auth: status %d", status)
	}
	if status, _ := b.Call(t, hub, http.MethodPost, "/v1/identity/entity", map[string]any{"name": entity, "metadata": metadata}); status != http.StatusOK && status != http.StatusNoContent {
		t.Fatalf("hub entity write: status %d", status)
	}
	status, out = b.Call(t, hub, http.MethodGet, "/v1/identity/entity/name/"+entity, nil)
	data, _ = out["data"].(map[string]any)
	id, _ := data["id"].(string)
	if status != http.StatusOK || id == "" {
		t.Fatalf("hub entity read: status %d", status)
	}
	aliased := false
	if aliases, ok := data["aliases"].([]any); ok {
		for _, a := range aliases {
			if m, _ := a.(map[string]any); m["name"] == entity && m["mount_accessor"] == accessor {
				aliased = true
			}
		}
	}
	if !aliased {
		if status, _ := b.Call(t, hub, http.MethodPost, "/v1/identity/entity-alias", map[string]any{"name": entity, "canonical_id": id, "mount_accessor": accessor}); status != http.StatusOK && status != http.StatusNoContent {
			t.Fatalf("hub entity alias: status %d", status)
		}
	}
	status, out = b.Call(t, hub, http.MethodPost, "/v1/auth/token/create/runtime-claim", map[string]any{
		"policies": []string{policy}, "entity_alias": entity, "ttl": ttl.String(), "explicit_max_ttl": ttl.String(), "no_default_policy": true, "renewable": false,
	})
	auth, _ := out["auth"].(map[string]any)
	token, _ := auth["client_token"].(string)
	tokenAccessor, _ := auth["accessor"].(string)
	if status != http.StatusOK || token == "" || tokenAccessor == "" {
		t.Fatalf("hub token create: status %d", status)
	}
	return ClaimToken{Token: token, Accessor: tokenAccessor}
}

// RevokeClaimToken is the hub's revoke by accessor; it returns the status.
func (b *Bao) RevokeClaimToken(t testing.TB, c ClaimToken) int {
	t.Helper()
	status, _ := b.Call(t, b.Login(t, "hub"), http.MethodPost, "/v1/auth/token/revoke-accessor", map[string]any{"accessor": c.Accessor})
	return status
}
