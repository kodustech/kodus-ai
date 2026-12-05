package main

import (
	"errors"
	"flag"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/injector"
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

func TestNoSecretStoreFlagsMeansNoStore(t *testing.T) {
	if store, err := openSecretStore(t); err != nil || store != nil {
		t.Fatalf("store %v, err %v", store, err)
	}
}
