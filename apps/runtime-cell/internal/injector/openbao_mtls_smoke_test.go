//go:build dockersmoke

package injector

import (
	"bytes"
	"context"
	"crypto/tls"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/testopenbao"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/testpki"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/tlsutil"
)

// OpenBao as shipped with listener/mtls.hcl: client-ca.pem bundles the hub's
// cell CA and the CA of the API's and the hub's client certificates. No
// certificate, or one of another CA, fails the handshake; the injector with
// the cell's identity reads its claim's org; a renewed identity is presented
// from the next connection; the health listener needs no certificate.
func TestOpenBaoWithClientCertificatesRequired(t *testing.T) {
	cells, err := testpki.NewCA("hub cell CA")
	if err != nil {
		t.Fatal(err)
	}
	clients, err := testpki.NewCA("openbao clients CA")
	if err != nil {
		t.Fatal(err)
	}
	other, err := testpki.NewCA("another CA")
	if err != nil {
		t.Fatal(err)
	}
	kodus, err := clients.Issue("kodus-api", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	b := testopenbao.StartWithOptions(t, testopenbao.Options{ClientCA: append(append([]byte{}, cells.PEM...), clients.PEM...), ClientCert: kodus})
	api := b.Login(t, "api")
	if status := b.WriteSecret(t, api, "org-a", "npm", npmValue, []string{npmHost}); status != http.StatusOK {
		t.Fatalf("api write with the clients CA's certificate: %d", status)
	}

	dial := func(certs ...tls.Certificate) error {
		c := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: b.Roots, Certificates: certs, MinVersion: tls.VersionTLS12}}}
		resp, err := c.Get(b.Address + "/v1/sys/health")
		if err == nil {
			resp.Body.Close()
		}
		return err
	}
	if err := dial(); err == nil {
		t.Fatal("a client with no certificate got past the handshake")
	}
	stranger, err := other.Issue("cell-x", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if err := dial(stranger); err == nil {
		t.Fatal("a certificate of another CA got past the handshake")
	}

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
		for _, f := range []string{"cert.pem", "key.pem"} {
			if err := os.Rename(filepath.Join(tmp, f), filepath.Join(dir, f)); err != nil {
				t.Fatal(err)
			}
		}
	}
	place(cells)
	identity, err := tlsutil.ReloadingCertificate(filepath.Join(dir, "cert.pem"), filepath.Join(dir, "key.pem"))
	if err != nil {
		t.Fatal(err)
	}
	claim := b.MintClaimToken(t, "org-a", time.Hour)
	store, err := NewOpenBaoSecrets(OpenBaoSecretsConfig{Address: b.Address, Mount: testopenbao.Mount, Roots: b.Roots, ClientCertificate: identity, Token: func(context.Context) (string, error) { return claim.Token, nil }})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(store.CloseIdleConnections)
	if got, err := store.Secret(context.Background(), "org-a", "npm"); err != nil || got.Value != npmValue {
		t.Fatalf("the injector with the cell identity: %v", err)
	}

	t.Run("a renewed identity is presented from the next connection", func(t *testing.T) {
		place(other)
		store.CloseIdleConnections()
		if _, err := store.Secret(context.Background(), "org-a", "npm"); err == nil {
			t.Fatal("the store still read: the old pair was presented, or another CA was accepted")
		}
		place(cells)
		store.CloseIdleConnections()
		if got, err := store.Secret(context.Background(), "org-a", "npm"); err != nil || got.Value != npmValue {
			t.Fatalf("after renewal: %v", err)
		}
	})

	t.Run("the health listener answers the probe without a certificate", func(t *testing.T) {
		out, err := testopenbao.Exec(t, b, "bao", "status", "-address=https://127.0.0.1:8210", "-ca-cert=/openbao/secrets/ca.pem", "-tls-server-name=runtime-openbao")
		if err != nil || !bytes.Contains(out, []byte("Sealed")) {
			t.Fatalf("bao status on the health listener: %v: %s", err, out)
		}
	})
}
