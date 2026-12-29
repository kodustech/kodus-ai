package main

import (
	"errors"
	"flag"
	"path/filepath"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/injector"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/testpki"
)

func openSecretStore(t *testing.T, args ...string) (injector.SecretStore, error) {
	t.Helper()
	fs := flag.NewFlagSet("injector", flag.ContinueOnError)
	o := registerSecretStoreOptions(fs)
	if err := fs.Parse(args); err != nil {
		t.Fatal(err)
	}
	return o.open()
}

// The shared store: the cell holds no OpenBao identity, so the address alone
// opens the store, which reads each claim's secrets with the claim's own token.
func TestSecretStoreOpensWithTheAddressAloneForPerClaimTokens(t *testing.T) {
	store, err := openSecretStore(t, "-openbao-addr", "https://runtime-openbao:8200")
	if err != nil || store == nil {
		t.Fatalf("store %v, err %v", store, err)
	}
}

// A dedicated cell may still hold a static AppRole narrowed to its org: both
// files or neither.
func TestSecretStoreRefusesHalfAStaticIdentity(t *testing.T) {
	for _, args := range [][]string{
		{"-openbao-addr", "https://runtime-openbao:8200", "-openbao-role-id-file", "/nonexistent/role-id"},
		{"-openbao-addr", "https://runtime-openbao:8200", "-openbao-secret-id-file", "/nonexistent/secret-id"},
		{"-openbao-role-id-file", "/nonexistent/role-id", "-openbao-secret-id-file", "/nonexistent/secret-id"},
	} {
		if _, err := openSecretStore(t, args...); !errors.Is(err, injector.ErrVaultConfig) {
			t.Errorf("%v: %v", args, err)
		}
	}
	store, err := openSecretStore(t, "-openbao-addr", "https://runtime-openbao:8200", "-openbao-role-id-file", "/nonexistent/role-id", "-openbao-secret-id-file", "/nonexistent/secret-id")
	if err != nil || store == nil {
		t.Fatalf("a dedicated cell's static identity: %v", err)
	}
}

// An OpenBao behind a public load balancer requires a client certificate:
// the injector presents the cell's identity (cell register's cert.pem and
// key.pem). Named explicitly, a pair that does not load stops the injector;
// left at the default, a host with no identity there presents none.
func TestSecretStoreClientCertificate(t *testing.T) {
	ca, err := testpki.NewCA("hub cell CA")
	if err != nil {
		t.Fatal(err)
	}
	leaf, err := ca.Issue("cell-1", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	if err := ca.WriteFiles(dir, "", leaf); err != nil {
		t.Fatal(err)
	}
	cert, key := filepath.Join(dir, "cert.pem"), filepath.Join(dir, "key.pem")
	if store, err := openSecretStore(t, "-openbao-addr", "https://runtime-openbao:8200", "-openbao-client-cert", cert, "-openbao-client-key", key); err != nil || store == nil {
		t.Fatalf("with the cell's pair: %v", err)
	}
	for _, args := range [][]string{
		{"-openbao-client-cert", filepath.Join(dir, "missing.pem"), "-openbao-client-key", key},
		{"-openbao-client-cert", cert, "-openbao-client-key", filepath.Join(dir, "missing.pem")},
		{"-openbao-client-cert", cert},
	} {
		if _, err := openSecretStore(t, append([]string{"-openbao-addr", "https://runtime-openbao:8200"}, args...)...); !errors.Is(err, injector.ErrVaultConfig) {
			t.Errorf("%v: %v", args, err)
		}
	}
	o := registerSecretStoreOptions(flag.NewFlagSet("injector", flag.ContinueOnError))
	if o.clientCert != "/etc/kodus/cell/identity/cert.pem" || o.clientKey != "/etc/kodus/cell/identity/key.pem" {
		t.Fatalf("defaults %q %q, want the identity cell register writes", o.clientCert, o.clientKey)
	}
}

// Through the hub: the cell identity is required (the hub admits the stream
// on it), and the hub must be a wss origin.
func TestSecretStoreViaHub(t *testing.T) {
	ca, err := testpki.NewCA("hub cell CA")
	if err != nil {
		t.Fatal(err)
	}
	leaf, err := ca.Issue("cell-1", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	if err := ca.WriteFiles(dir, "", leaf); err != nil {
		t.Fatal(err)
	}
	base := []string{"-openbao-addr", "https://runtime-openbao:8200", "-openbao-hub-ca", filepath.Join(dir, "ca.pem")}
	pair := []string{"-openbao-client-cert", filepath.Join(dir, "cert.pem"), "-openbao-client-key", filepath.Join(dir, "key.pem")}
	if store, err := openSecretStore(t, append(append(base, pair...), "-openbao-via-hub", "wss://runtime-hub:8443")...); err != nil || store == nil {
		t.Fatalf("via the hub: %v", err)
	}
	if _, err := openSecretStore(t, append(append(base, pair...), "-openbao-via-hub", "https://runtime-hub:8443")...); !errors.Is(err, injector.ErrVaultConfig) {
		t.Errorf("a hub that is not wss: %v", err)
	}
	if _, err := openSecretStore(t, append(base, "-openbao-via-hub", "wss://runtime-hub:8443")...); !errors.Is(err, injector.ErrVaultConfig) {
		t.Errorf("via the hub with no cell identity: %v", err)
	}
}

func TestNoSecretStoreFlagsMeansNoStore(t *testing.T) {
	if store, err := openSecretStore(t); err != nil || store != nil {
		t.Fatalf("store %v, err %v", store, err)
	}
}
