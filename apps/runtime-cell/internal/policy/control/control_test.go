package control

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/policy"
)

func TestPushAndRemove(t *testing.T) {
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	store := policy.NewStore(nil)
	var deleted []string
	srv := httptest.NewServer((&Server{Policies: store, AgentKey: pub, OnDelete: func(id string) { deleted = append(deleted, id) }}).Handler())
	defer srv.Close()
	p := Pusher{Endpoints: []Endpoint{{Name: "egress", URL: srv.URL}}, Key: priv}
	pol := policy.ClaimPolicy{ClaimID: "claim-1", OrgID: "o", Sources: []string{"10.0.0.1"}, Phase: policy.PhaseTest, ExpiresAt: time.Now().Add(time.Hour), IssuedAt: time.Now()}
	if err := p.Push(context.Background(), pol); err != nil {
		t.Fatal(err)
	}
	if _, ok := store.ForSource(net.ParseIP("10.0.0.1")); !ok {
		t.Fatal("not stored")
	}
	if err := p.Remove(context.Background(), "claim-1"); err != nil {
		t.Fatal(err)
	}
	if _, ok := store.ForSource(net.ParseIP("10.0.0.1")); ok || len(deleted) != 1 {
		t.Fatal("not removed")
	}
}

// A component that cannot enforce a policy refuses it at the push, by name
// and with its reason, and keeps the one it had: the agent's Push fails
// instead of the claim running on a policy nobody enforces.
func TestAPolicyTheComponentCannotEnforceIsRefusedAtThePushAndNotStored(t *testing.T) {
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	store := policy.NewStore(nil)
	var applied int
	srv := httptest.NewServer((&Server{
		Policies: store, AgentKey: pub, OnPolicy: func(policy.ClaimPolicy) { applied++ },
		Enforceable: func(p policy.ClaimPolicy) error {
			if len(p.CredentialHosts) > 0 {
				return errors.New("no injector")
			}
			return nil
		},
	}).Handler())
	defer srv.Close()
	p := Pusher{Endpoints: []Endpoint{{Name: "egress", URL: srv.URL}}, Key: priv}
	pol := policy.ClaimPolicy{ClaimID: "claim-1", OrgID: "o", Sources: []string{"10.0.0.1"}, Phase: policy.PhaseTest, ExpiresAt: time.Now().Add(time.Hour), IssuedAt: time.Now()}
	if err := p.Push(context.Background(), pol); err != nil {
		t.Fatal(err)
	}
	pol.Allow, pol.CredentialHosts = []string{"api.example"}, []string{"api.example"}
	err := p.Push(context.Background(), pol)
	if err == nil || !strings.Contains(err.Error(), "egress: status 422: no injector") {
		t.Fatalf("an unenforceable policy pushed: %v", err)
	}
	if got, ok := store.ForClaim("claim-1"); !ok || len(got.CredentialHosts) != 0 || applied != 1 {
		t.Fatalf("the store after the refusal: %+v %v, applied %d", got, ok, applied)
	}
}

// A removal the endpoint refused is an error: before, Remove ignored the
// status, so a 403 counted as done and the policy stayed on the proxy.
func TestRemoveReportsARefusedRemoval(t *testing.T) {
	pub, _, _ := ed25519.GenerateKey(rand.Reader)
	_, otherKey, _ := ed25519.GenerateKey(rand.Reader)
	srv := httptest.NewServer((&Server{Policies: policy.NewStore(nil), AgentKey: pub}).Handler())
	defer srv.Close()
	err := Pusher{Endpoints: []Endpoint{{Name: "egress", URL: srv.URL}}, Key: otherKey}.Remove(context.Background(), "claim-1")
	if err == nil || !strings.Contains(err.Error(), "403") {
		t.Fatalf("refused removal reported as %v", err)
	}
}

func TestRemovalSignedLongAgoIsRefused(t *testing.T) {
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	srv := httptest.NewServer((&Server{Policies: policy.NewStore(nil), AgentKey: pub}).Handler())
	defer srv.Close()
	sig, at := SignRemoval(priv, "claim-1", time.Now().Add(-time.Hour))
	req, _ := http.NewRequest(http.MethodDelete, srv.URL+"/v1/policy/claim-1", nil)
	req.Header.Set(SignatureHeader, sig)
	req.Header.Set(SignedAtHeader, at)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("old removal: %d", resp.StatusCode)
	}
	// The signature is bound to the claim: it does not remove another one.
	sig, at = SignRemoval(priv, "claim-1", time.Now())
	req, _ = http.NewRequest(http.MethodDelete, srv.URL+"/v1/policy/claim-2", nil)
	req.Header.Set(SignatureHeader, sig)
	req.Header.Set(SignedAtHeader, at)
	resp, _ = http.DefaultClient.Do(req)
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("removal for another claim: %d", resp.StatusCode)
	}
}

func TestParseEndpointsNamesEveryComponent(t *testing.T) {
	eps, err := ParseEndpoints("egress=https://e:9443, resolver=https://r:9444,injector=https://i:9445/", RequiredEndpoints...)
	if err != nil || len(eps) != 3 || URL(eps, EndpointInjector) != "https://i:9445" {
		t.Fatalf("%+v %v", eps, err)
	}
	for _, bad := range []string{
		"https://e:9443,https://r:9444",                              // no names
		"egress=https://e:9443,resolver=https://r:9444",              // no injector
		"egress=http://e:9443,resolver=https://r,injector=https://i", // plain http
		"egress=https://e,egress=https://e2,resolver=https://r,injector=https://i",
	} {
		if _, err := ParseEndpoints(bad, RequiredEndpoints...); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
}

// A failing component is named in the error.
func TestPushNamesTheEndpointThatFailed(t *testing.T) {
	_, priv, _ := ed25519.GenerateKey(rand.Reader)
	down := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusServiceUnavailable) }))
	defer down.Close()
	err := Pusher{Endpoints: []Endpoint{{Name: "injector", URL: down.URL}}, Key: priv}.Remove(context.Background(), "claim-1")
	if err == nil || !strings.HasPrefix(err.Error(), "injector: status 503") {
		t.Fatalf("%v", err)
	}
}

// A component whose host's disk stalled answers late: the push asks again
// instead of costing the claim its host. One that refuses is asked once.
func TestAPushAsksAgainAComponentThatAnswersLate(t *testing.T) {
	_, priv, _ := ed25519.GenerateKey(rand.Reader)
	var asked atomic.Int32
	late := func(times int32, code int) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.Copy(io.Discard, r.Body)
			if asked.Add(1) <= times {
				<-r.Context().Done()
				return
			}
			w.WriteHeader(code)
		}))
	}
	push := func(ctx context.Context, srv *httptest.Server) error {
		defer srv.Close()
		asked.Store(0)
		p := Pusher{Endpoints: []Endpoint{{Name: "egress", URL: srv.URL}}, HTTP: &http.Client{Timeout: 100 * time.Millisecond}, Key: priv}
		return p.Push(ctx, policy.ClaimPolicy{ClaimID: "claim-1", OrgID: "o", Sources: []string{"10.0.0.1"}, Phase: policy.PhaseTest, ExpiresAt: time.Now().Add(time.Hour), IssuedAt: time.Now()})
	}
	if err := push(context.Background(), late(2, http.StatusNoContent)); err != nil || asked.Load() != 3 {
		t.Fatalf("%v after %d requests", err, asked.Load())
	}
	if err := push(context.Background(), late(100, http.StatusNoContent)); err == nil || asked.Load() != endpointTries {
		t.Fatalf("%v after %d requests", err, asked.Load())
	}
	if err := push(context.Background(), late(0, http.StatusConflict)); err == nil || asked.Load() != 1 {
		t.Fatalf("a refusal was asked %d times: %v", asked.Load(), err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if err := push(ctx, late(100, http.StatusNoContent)); err == nil || asked.Load() != 1 {
		t.Fatalf("a cancelled claim was asked %d times: %v", asked.Load(), err)
	}
}

// The claim's secret token goes to the injector alone: the proxy and the
// resolver hold no credential, so their copy of the signed policy names none.
func TestTheSecretTokenReachesTheInjectorAndNoOtherComponent(t *testing.T) {
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	stores := map[string]*policy.Store{}
	var eps []Endpoint
	for _, name := range RequiredEndpoints {
		stores[name] = policy.NewStore(nil)
		srv := httptest.NewServer((&Server{Policies: stores[name], AgentKey: pub}).Handler())
		t.Cleanup(srv.Close)
		eps = append(eps, Endpoint{Name: name, URL: srv.URL})
	}
	pol, _, err := policy.Build(policy.Spec{
		ClaimID: "claim-1", OrgID: "org-a", Phase: policy.PhaseTest, Sources: []string{"10.0.0.1"}, Base: []string{"registry.test"},
		Secrets:     []policy.Secret{{ID: "npm", Placeholder: "kph_abcdefghijklmnopqrstuvwxyz234567", Hosts: []string{"npm.corp.example"}}},
		SecretToken: "s.syntheticClaimToken0123456789", ExpiresAt: time.Now().Add(time.Hour), IssuedAt: time.Now(),
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := (Pusher{Endpoints: eps, Key: priv}).Push(context.Background(), pol); err != nil {
		t.Fatal(err)
	}
	for name, store := range stores {
		got, ok := store.ForClaim("claim-1")
		if !ok {
			t.Fatalf("%s holds no policy", name)
		}
		if want := name == EndpointInjector; (got.SecretToken != "") != want {
			t.Errorf("%s: token present %v, want %v", name, got.SecretToken != "", want)
		}
		if len(got.Secrets) != 1 || got.Secrets[0].ID != "npm" {
			t.Errorf("%s lost the secrets: %v", name, got.Secrets)
		}
	}
}
