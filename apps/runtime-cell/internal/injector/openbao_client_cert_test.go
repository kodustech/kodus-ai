package injector

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/testpki"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/tlsutil"
)

// Cloud's OpenBao sits behind a public load balancer and answers only a
// client certificate of its client CA (the hub's cell CA): the injector, the
// cell agent's environment reader and a dedicated cell's AppRole login present
// the cell's identity, read again from disk when the renewer replaced it.
func TestStorePresentsTheCellCertificateOpenBaoRequires(t *testing.T) {
	cells, err := testpki.NewCA("hub cell CA")
	if err != nil {
		t.Fatal(err)
	}
	other, err := testpki.NewCA("another CA")
	if err != nil {
		t.Fatal(err)
	}
	server, err := cells.Issue("runtime-openbao", time.Hour, "127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	s := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(kvRecord(map[string]any{"value": npmValue, "hosts": []string{npmHost}, "organizationId": "org-a", "secretId": "npm"}))
	}))
	s.Config.ErrorLog = log.New(io.Discard, "", 0)
	s.TLS = &tls.Config{Certificates: []tls.Certificate{server}, ClientAuth: tls.RequireAndVerifyClientCert, ClientCAs: cells.Pool(), MinVersion: tls.VersionTLS12}
	s.StartTLS()
	t.Cleanup(s.Close)

	dir := t.TempDir()
	place := func(ca *testpki.CA) {
		t.Helper()
		leaf, err := ca.Issue("cell-1", time.Hour)
		if err != nil {
			t.Fatal(err)
		}
		tmp := t.TempDir()
		if err := ca.WriteFiles(tmp, "", leaf); err != nil {
			t.Fatal(err)
		}
		for _, f := range []string{"cert.pem", "key.pem"} { // the renewer's two renames
			if err := os.Rename(filepath.Join(tmp, f), filepath.Join(dir, f)); err != nil {
				t.Fatal(err)
			}
		}
	}
	place(cells)
	cert, err := tlsutil.ReloadingCertificate(filepath.Join(dir, "cert.pem"), filepath.Join(dir, "key.pem"))
	if err != nil {
		t.Fatal(err)
	}
	open := func(clientCert func(*tls.CertificateRequestInfo) (*tls.Certificate, error)) *OpenBaoSecrets {
		t.Helper()
		store, err := NewOpenBaoSecrets(OpenBaoSecretsConfig{Address: s.URL, Mount: "runtime-kv", Roots: cells.Pool(), ClientCertificate: clientCert})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(store.CloseIdleConnections)
		return store
	}
	ctx := WithClaimToken(context.Background(), "s.syntheticClaimToken0123456789")

	if _, err := open(nil).Secret(ctx, "org-a", "npm"); err == nil {
		t.Fatal("read without a client certificate")
	}
	store := open(cert)
	if got, err := store.Secret(ctx, "org-a", "npm"); err != nil || got.Value != npmValue {
		t.Fatalf("read with the cell certificate: %v", err)
	}

	t.Run("a renewed pair is presented from the next connection", func(t *testing.T) {
		place(other)
		store.CloseIdleConnections()
		if _, err := store.Secret(ctx, "org-a", "npm"); err == nil {
			t.Fatal("a certificate of another CA was accepted, or the old pair was still presented")
		}
		place(cells)
		store.CloseIdleConnections()
		if _, err := store.Secret(ctx, "org-a", "npm"); err != nil {
			t.Fatalf("after renewal: %v", err)
		}
	})

	t.Run("the environment reader and the AppRole login present it too", func(t *testing.T) {
		reader, err := NewOpenBaoReader(OpenBaoReaderConfig{
			Address: s.URL, Mount: "runtime-kv", Roots: cells.Pool(), ClientCertificate: cert,
			Scope: SecretScope{OrganizationID: "org-a", EnvironmentID: "env-1"}, Token: func(context.Context) (string, error) { return "t", nil },
		})
		if err != nil {
			t.Fatal(err)
		}
		defer reader.CloseIdleConnections()
		if reader.transport.TLSClientConfig.GetClientCertificate == nil {
			t.Fatal("the environment reader presents no client certificate")
		}
		login := &AppRoleToken{Address: s.URL, Roots: cells.Pool(), ClientCertificate: cert, RoleIDFile: "r", SecretIDFile: "s"}
		_, _ = login.Token(context.Background())
		if tr, ok := login.client.Transport.(*http.Transport); !ok || tr.TLSClientConfig.GetClientCertificate == nil {
			t.Fatal("the AppRole login presents no client certificate")
		}
	})
}
