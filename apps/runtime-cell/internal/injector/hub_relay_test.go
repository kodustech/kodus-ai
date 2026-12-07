package injector

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/testpki"
)

// The injector reaches OpenBao through the hub: one WebSocket per connection
// on /cells/vault, opened with the cell identity, piped by the hub to the one
// OpenBao address. The TLS to OpenBao runs inside, so what the hub handles is
// ciphertext; the address the injector asks for is never sent.
func TestStoreReadsThroughTheHubRelay(t *testing.T) {
	cells, err := testpki.NewCA("hub cell CA")
	if err != nil {
		t.Fatal(err)
	}
	baoCert, err := cells.Issue("runtime-openbao", time.Hour, "runtime-openbao")
	if err != nil {
		t.Fatal(err)
	}
	bao := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(kvRecord(map[string]any{"value": npmValue, "hosts": []string{npmHost}, "organizationId": "org-a", "secretId": "npm"}))
	}))
	bao.Config.ErrorLog = log.New(io.Discard, "", 0)
	bao.TLS = &tls.Config{Certificates: []tls.Certificate{baoCert}, ClientAuth: tls.RequireAndVerifyClientCert, ClientCAs: cells.Pool(), MinVersion: tls.VersionTLS12}
	bao.StartTLS()
	t.Cleanup(bao.Close)
	baoAddr := bao.Listener.Addr().String()

	// The hub's relay, as vault-relay.ts: mTLS from cells, path fixed, bytes piped to baoAddr only.
	var mu sync.Mutex
	var piped bytes.Buffer
	var paths []string
	hubCert, err := cells.Issue("runtime-hub", time.Hour, "127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	hub := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		paths = append(paths, r.URL.RequestURI())
		mu.Unlock()
		if r.URL.Path != HubRelayPath || len(r.TLS.PeerCertificates) == 0 {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		ws, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		cell := websocket.NetConn(context.Background(), ws, websocket.MessageBinary)
		up, err := net.Dial("tcp", baoAddr)
		if err != nil {
			_ = cell.Close()
			return
		}
		tap := func(dst io.Writer, src io.Reader) {
			buf := make([]byte, 32<<10)
			for {
				n, err := src.Read(buf)
				if n > 0 {
					mu.Lock()
					piped.Write(buf[:n])
					mu.Unlock()
					if _, werr := dst.Write(buf[:n]); werr != nil {
						return
					}
				}
				if err != nil {
					return
				}
			}
		}
		go func() { tap(up, cell); _ = up.Close() }()
		tap(cell, up)
		_ = cell.Close()
	}))
	hub.Config.ErrorLog = log.New(io.Discard, "", 0)
	hub.TLS = &tls.Config{Certificates: []tls.Certificate{hubCert}, ClientAuth: tls.RequireAndVerifyClientCert, ClientCAs: cells.Pool(), MinVersion: tls.VersionTLS12}
	hub.StartTLS()
	t.Cleanup(hub.Close)

	identity, err := cells.Issue("cell-1", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	present := func(*tls.CertificateRequestInfo) (*tls.Certificate, error) { return &identity, nil }
	dial, err := HubRelayDialer("wss://"+hub.Listener.Addr().String(), &tls.Config{RootCAs: cells.Pool(), GetClientCertificate: present, MinVersion: tls.VersionTLS13})
	if err != nil {
		t.Fatal(err)
	}
	// The address the store asks for does not resolve here: only the relay can reach OpenBao.
	store, err := NewOpenBaoSecrets(OpenBaoSecretsConfig{Address: "https://runtime-openbao:8200", Mount: "runtime-kv", Roots: cells.Pool(), ClientCertificate: present, Dial: dial})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(store.CloseIdleConnections)
	got, err := store.Secret(WithClaimToken(context.Background(), "s.syntheticClaimToken0123456789"), "org-a", "npm")
	if err != nil || got.Value != npmValue {
		t.Fatalf("read through the relay: %v", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if piped.Len() == 0 {
		t.Fatal("nothing went through the relay")
	}
	for _, plain := range []string{npmValue, "s.syntheticClaimToken0123456789", "/v1/runtime-kv"} {
		if bytes.Contains(piped.Bytes(), []byte(plain)) {
			t.Fatalf("the relay handled %q in plaintext", plain)
		}
	}
	for _, p := range paths {
		if p != HubRelayPath || strings.Contains(p, "8200") {
			t.Fatalf("the cell sent %q: the destination is the hub's to choose", p)
		}
	}
}

func TestHubRelayDialerTakesOnlyAWssHub(t *testing.T) {
	for _, hub := range []string{"https://hub:443", "ws://hub", "wss://hub/other", "wss://hub?target=x", "wss://user@hub"} {
		if _, err := HubRelayDialer(hub, &tls.Config{MinVersion: tls.VersionTLS13}); !errors.Is(err, ErrVaultConfig) {
			t.Errorf("%s: %v", hub, err)
		}
	}
}
