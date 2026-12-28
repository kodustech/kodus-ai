package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/testpki"
)

func TestAVaultFromTheBootstrapIsReachedOnlyThroughTheHub(t *testing.T) {
	for _, name := range []string{"RUNTIME_OPENBAO_ADDR", "RUNTIME_OPENBAO_VIA_HUB", "RUNTIME_OPENBAO_CA_FILE", "RUNTIME_OPENBAO_CLIENT_CERT_FILE", "RUNTIME_OPENBAO_CLIENT_KEY_FILE"} {
		t.Setenv(name, "")
	}
	ca, err := testpki.NewCA("vault-test-ca")
	if err != nil {
		t.Fatal(err)
	}
	var direct atomic.Int32
	vault := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { direct.Add(1) }))
	defer vault.Close()
	dir := t.TempDir()
	cert, key, caFile := filepath.Join(dir, "cert.pem"), filepath.Join(dir, "key.pem"), filepath.Join(dir, "ca.pem")
	leaf, err := ca.Issue("cell-a", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if err := ca.WriteFiles(dir, "", leaf); err != nil {
		t.Fatal(err)
	}
	if _, _, err := environmentBindingReader(cert, key, caFile, "wss://127.0.0.1:1/v1/cell"); !errors.Is(err, errBindingsUnconfigured) {
		t.Fatalf("no vault named: %v", err)
	}
	if err := writeVaultFile(cert, &vaultFile{Address: "https://" + vault.Listener.Addr().String(), CA: string(ca.PEM)}); err != nil {
		t.Fatal(err)
	}
	read, viaHub, err := environmentBindingReader(cert, key, caFile, "wss://127.0.0.1:1/v1/cell")
	if err != nil || !viaHub {
		t.Fatalf("via hub %v: %v", viaHub, err)
	}
	// The hub is down: the read fails, and the vault's own address was never dialed.
	if _, err := read(context.Background(), "org-a", "env-1", "ref-v1", "s.syntheticBindingToken"); err == nil || direct.Load() != 0 {
		t.Fatalf("err %v, direct dials %d", err, direct.Load())
	}
	// A host made from a template registers again: the old file goes when its bootstrap names no vault.
	if err := writeVaultFile(cert, nil); err != nil {
		t.Fatal(err)
	}
	if got, err := readVaultFile(cert); got != nil || err != nil {
		t.Fatalf("stale vault file kept: %v %v", got, err)
	}
}

func TestABootstrapWithABadVaultIsRefused(t *testing.T) {
	const pem = "-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----\n"
	for name, tc := range map[string]struct {
		v  vaultFile
		ok bool
	}{
		"good":      {vaultFile{"https://runtime-openbao:8200", pem}, true},
		"plaintext": {vaultFile{"http://runtime-openbao:8200", pem}, false},
		"userinfo":  {vaultFile{"https://u:p@runtime-openbao:8200", pem}, false},
		"path":      {vaultFile{"https://runtime-openbao:8200/v1", pem}, false},
		"no CA":     {vaultFile{"https://runtime-openbao:8200", ""}, false},
	} {
		raw, _ := json.Marshal(bootstrapFile{HubURL: "https://hub.example:3410", HubCA: pem, Token: "kcf_x", Vault: &tc.v})
		f := filepath.Join(t.TempDir(), "b.json")
		if err := os.WriteFile(f, raw, 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := readBootstrap(f); (err == nil) != tc.ok {
			t.Fatalf("%s: %v", name, err)
		}
	}
}
