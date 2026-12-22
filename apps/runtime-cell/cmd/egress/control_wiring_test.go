package main

import (
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"net/http"
	"net/http/httptest"
	"testing"

	cellmetrics "github.com/kodustech/kodus-ai/apps/runtime-cell/internal/metrics"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/tlsutil"
)

// The control port is what the agent reads the egress through: the policy
// control handler, the mirror's metrics, and every name a claim resolved. The
// last is the pinned agent's alone: a mux that served it to any certificate
// of the CA (or dropped a route) passed every test before.
func TestControlPortServesTheControlHandlerAndPinsTheQueriesToTheAgent(t *testing.T) {
	rig := startEgress(t)
	peer := tlsutil.Peer{CN: "cell-1"}
	mux := controlMux(rig.d, cellmetrics.NewRegistry(), peer)
	get := func(path string, cn string) int {
		r := httptest.NewRequest(http.MethodGet, path, nil)
		if cn != "" {
			r.TLS = &tls.ConnectionState{VerifiedChains: [][]*x509.Certificate{{{Subject: pkix.Name{CommonName: cn}}}}}
		}
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		return w.Code
	}
	// "/" is the control handler: what it answers, the port answers.
	for _, path := range []string{"/v1/events", "/v1/connections", "/metrics", "/nope"} {
		want := httptest.NewRecorder()
		rig.d.control.Handler().ServeHTTP(want, httptest.NewRequest(http.MethodGet, path, nil))
		if got := get(path, ""); got != want.Code {
			t.Fatalf("%s: the port answers %d, the control handler %d", path, got, want.Code)
		}
	}
	if code := get("/metrics/mirror", ""); code != http.StatusOK {
		t.Fatalf("/metrics/mirror: %d", code)
	}
	if code := get("/v1/queries?claim=c1", ""); code != http.StatusForbidden {
		t.Fatalf("queries without a verified peer: %d, want 403", code)
	}
	if code := get("/v1/queries?claim=c1", "another-cell"); code != http.StatusForbidden {
		t.Fatalf("queries from another certificate of the CA: %d, want 403", code)
	}
	if code := get("/v1/queries?claim=c1", "cell-1"); code != http.StatusOK {
		t.Fatalf("queries from the pinned agent: %d, want 200", code)
	}
}
