package main

import (
	"context"
	"crypto/tls"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/testpki"
)

// The agent reads an environment credential from OpenBao itself: to an OpenBao
// that requires a client certificate it presents its own identity (-cert,
// -key), or RUNTIME_OPENBAO_CLIENT_CERT_FILE / _KEY_FILE when set.
func TestEnvironmentBindingReaderPresentsTheCellIdentity(t *testing.T) {
	cells, err := testpki.NewCA("hub cell CA")
	if err != nil {
		t.Fatal(err)
	}
	server, err := cells.Issue("runtime-openbao", time.Hour, "127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	var reached atomic.Int32
	s := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		reached.Add(1)
		w.WriteHeader(http.StatusForbidden)
	}))
	s.Config.ErrorLog = log.New(io.Discard, "", 0)
	s.TLS = &tls.Config{Certificates: []tls.Certificate{server}, ClientAuth: tls.RequireAndVerifyClientCert, ClientCAs: cells.Pool(), MinVersion: tls.VersionTLS12}
	s.StartTLS()
	t.Cleanup(s.Close)

	dir := t.TempDir()
	leaf, err := cells.Issue("cell-1", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if err := cells.WriteFiles(dir, "", leaf); err != nil {
		t.Fatal(err)
	}
	t.Setenv("RUNTIME_OPENBAO_ADDR", s.URL)
	t.Setenv("RUNTIME_OPENBAO_CA_FILE", filepath.Join(dir, "ca.pem"))

	read, viaHub, err := environmentBindingReader(filepath.Join(dir, "cert.pem"), filepath.Join(dir, "key.pem"), filepath.Join(dir, "ca.pem"), "")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = read(context.Background(), "org-a", "env-1", "ref-v1", "s.syntheticBindingToken")
	if viaHub || reached.Load() != 1 {
		t.Fatal("the request did not get past the TLS handshake with the cell identity")
	}

	if _, _, err := environmentBindingReader(filepath.Join(dir, "missing.pem"), filepath.Join(dir, "key.pem"), filepath.Join(dir, "ca.pem"), ""); err == nil {
		t.Fatal("an identity that does not load was accepted")
	}
	other := t.TempDir()
	if err := os.WriteFile(filepath.Join(other, "cert.pem"), []byte("not a certificate"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("RUNTIME_OPENBAO_CLIENT_CERT_FILE", filepath.Join(other, "cert.pem"))
	t.Setenv("RUNTIME_OPENBAO_CLIENT_KEY_FILE", filepath.Join(dir, "key.pem"))
	if _, _, err := environmentBindingReader(filepath.Join(dir, "cert.pem"), filepath.Join(dir, "key.pem"), filepath.Join(dir, "ca.pem"), ""); err == nil {
		t.Fatal("RUNTIME_OPENBAO_CLIENT_CERT_FILE was not the pair used")
	}
	t.Setenv("RUNTIME_OPENBAO_CLIENT_CERT_FILE", "")
	t.Setenv("RUNTIME_OPENBAO_CLIENT_KEY_FILE", "")
	t.Setenv("RUNTIME_OPENBAO_VIA_HUB", "https://not-a-wss-hub")
	if _, _, err := environmentBindingReader(filepath.Join(dir, "cert.pem"), filepath.Join(dir, "key.pem"), filepath.Join(dir, "ca.pem"), ""); err == nil {
		t.Fatal("a hub relay that is not wss was accepted")
	}
	t.Setenv("RUNTIME_OPENBAO_VIA_HUB", "wss://runtime-hub:8443")
	if _, _, err := environmentBindingReader(filepath.Join(dir, "cert.pem"), filepath.Join(dir, "key.pem"), filepath.Join(dir, "ca.pem"), ""); err != nil {
		t.Fatalf("via the hub: %v", err)
	}
}
