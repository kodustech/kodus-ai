package agent

import (
	"context"
	"encoding/json"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/agent/claims"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/observer"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

const (
	derivedFirst  = "first-synthetic-opaque-000111222"
	derivedSecond = "second-synthetic-opaque-333444555"
	derivedCookie = "cookie-synthetic-opaque-666777888"
	derivedHash   = "synthetic-stored-hash-999000111"
)

// rotatingApp answers every guarded request with a new token and a new cookie, and its observer hands back a row sample
// whenever it is asked for one.
type rotatingApp struct {
	mu      sync.Mutex
	answers map[string]string // path -> body
	dbAsked map[string]bool   // path -> the frame asked for database effects
	sent    map[string]protocol.HTTPProbe
}

func (o *rotatingApp) Run(_ context.Context, frame []byte) (*protocol.StepResultBody, string, error) {
	m, err := protocol.Decode(frame)
	if err != nil {
		return nil, "", err
	}
	b := m.Body.(*protocol.ProbeRunBody)
	http := *b.Probe.Spec.HTTP
	o.mu.Lock()
	defer o.mu.Unlock()
	o.dbAsked[http.Path], o.sent[http.Path] = b.Evidence != nil, http
	p := &protocol.ProbeResult{
		StepID: b.StepID, ImageID: "x", Transport: protocol.ProbeResultTransportOk, Requests: []protocol.RequestLogEntry{},
		HTTP: &protocol.ProbeResultHTTP{Status: 200, Headers: map[string]string{"content-type": "application/json", "set-cookie": "sid=" + derivedCookie + "; Path=/"}, Body: o.answers[http.Path]},
	}
	if b.Evidence != nil {
		p.Evidence = &protocol.ProbeEvidence{T0: "2026-01-01T00:00:00.000Z", Db: &protocol.DBEffects{Engine: "postgres", Service: "db", Tables: []protocol.DBTableEffect{{Table: "users", Updated: 1}}, Sample: []protocol.DBSample{{Table: "users", Columns: []string{"hash"}, Rows: [][]json.RawMessage{{json.RawMessage(`"` + derivedHash + `"`)}}}}}}
	}
	return &protocol.StepResultBody{StepID: b.StepID, Executor: protocol.ExecutorObserver, ImageID: "x", VMHealth: protocol.VMHealthOk, Probe: p}, "", nil
}

func derivedHarness(t *testing.T, bindings ...protocol.ClaimAcquireBodyEnvironmentBindingsItem) (*harness, *rotatingApp, *claims.Claim) {
	t.Helper()
	app := &rotatingApp{dbAsked: map[string]bool{}, sent: map[string]protocol.HTTPProbe{}, answers: map[string]string{
		"/session": `{"accessToken":"` + derivedFirst + `"}`,
		"/me":      `{"accessToken":"` + derivedSecond + `","name":"ordinary"}`,
		"/last":    `{"ok":true}`,
	}}
	h := newHarness(t, func(c *Config) {
		c.Observers = func(context.Context, ClaimInfo, []observer.Target) (observer.Client, error) { return app, nil }
		c.BindingReader = func(context.Context, string, string, string, string) (string, error) {
			return "synthetic-binding-value-123", nil
		}
	})
	h.a.accepts = protocol.Accepted(&protocol.AckBody{Accepts: []string{protocol.FeatureHeldValues, protocol.FeatureDBEffects}})
	h.ready("claim-1")
	c, _ := h.a.claims.Get("claim-1")
	c.Acquire.Consumer, c.Acquire.EnvironmentBindings, c.BindingToken = protocol.ConsumerRuntime, bindings, "claim-only"
	c.SetSession("member", &claims.Session{Service: "api", Authorization: "Bearer signed-in-synthetic-1234"})
	return h, app, c
}

func memberLogin() protocol.ClaimAcquireBodyEnvironmentBindingsItem {
	return protocol.ClaimAcquireBodyEnvironmentBindingsItem{Name: "member", Consumer: protocol.ClaimAcquireBodyEnvironmentBindingsItemConsumerLogin}
}

func memberHeader() protocol.ClaimAcquireBodyEnvironmentBindingsItem {
	return protocol.ClaimAcquireBodyEnvironmentBindingsItem{Ref: "pin", Version: 1, Name: "member", Consumer: "probe", Service: ptr("api"), Header: ptr("X-Api-Key")}
}

var derivedDB = &protocol.EvidenceRequest{Capture: []protocol.EvidenceCapture{protocol.EvidenceCaptureDb}}

// derivedStep is a request that may name a role, send the token an earlier step held and hold the one it is answered.
func derivedStep(step, path, role, from string, capture bool) *protocol.ProbeRunBody {
	hold := &protocol.ProbeRunBodyHold{}
	headers := map[string]string{}
	if from != "" {
		headers["Authorization"] = "Bearer {{token}}"
		hold.Fill = []protocol.ProbeRunBodyHoldFillItem{{Name: "token", From: from}}
	}
	if capture {
		hold.Capture = []protocol.ProbeRunBodyHoldCaptureItem{{Name: "token", Path: heldKeyPath("accessToken")}}
	}
	b := heldProbe(step, "api", path, headers, hold)
	b.Evidence = derivedDB
	if role != "" {
		b.Probe.Spec.HTTP.Role = ptr(role)
	}
	return b
}

func assertAbsent(t *testing.T, r *protocol.StepResultBody, values ...string) {
	t.Helper()
	text, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	for _, v := range values {
		if strings.Contains(string(text), v) {
			t.Fatalf("step %s carries %q: %s", r.StepID, v, text)
		}
	}
}

// A token held from a step that carried a credential of the environment is that credential's own, through any number of
// steps: what each of them is answered is masked, and none asks for database effects.
func TestAValueHeldFromACredentialedStepIsTreatedAsTheCredential(t *testing.T) {
	for name, binding := range map[string]protocol.ClaimAcquireBodyEnvironmentBindingsItem{"login": memberLogin(), "probe header": memberHeader()} {
		t.Run(name, func(t *testing.T) {
			h, app, _ := derivedHarness(t, binding)
			steps := []*protocol.ProbeRunBody{
				derivedStep(heldLogin, "/session", "member", "", true),
				derivedStep(heldCall, "/me", "", heldLogin, true),
				derivedStep(heldAgain, "/last", "", heldCall, false),
			}
			for i, b := range steps {
				r := h.playHeld(t, b)
				if r.Probe == nil {
					t.Fatalf("step %d was not sent", i)
				}
				if b.Hold.Capture != nil && !slices.Equal(r.Held, []string{"token"}) {
					t.Fatalf("step %d held %q", i, r.Held)
				}
				assertAbsent(t, r, derivedFirst, derivedSecond, derivedCookie, derivedHash)
				if path := b.Probe.Spec.HTTP.Path; app.dbAsked[path] || r.Probe.Evidence != nil {
					t.Fatalf("%s: database effects asked %v, kept %+v", path, app.dbAsked[path], r.Probe.Evidence)
				}
			}
			if got := app.sent["/last"].Headers["Authorization"]; got != "Bearer "+derivedSecond {
				t.Fatalf("the last step was not sent the token of the step before: %q", got)
			}
		})
	}
}

// An account the plan made itself is no credential of the environment: its rows are evidence. The token it is given on
// the way is still masked.
func TestAValueHeldFromAnAccountThePlanMadeKeepsItsDatabaseEvidence(t *testing.T) {
	h, app, _ := derivedHarness(t, memberLogin())
	app.answers["/session"] = `{"accessToken":"` + syntheticJWT("made") + `"}`
	if r := h.playHeld(t, derivedStep(heldLogin, "/session", "", "", true)); !slices.Equal(r.Held, []string{"token"}) {
		t.Fatalf("held %q", r.Held)
	}
	r := h.playHeld(t, derivedStep(heldCall, "/me", "", heldLogin, true))
	assertAbsent(t, r, derivedSecond, derivedCookie)
	if !app.dbAsked["/me"] || r.Probe.Evidence == nil || r.Probe.Evidence.Db == nil {
		t.Fatalf("the database evidence is gone: asked %v, evidence %+v", app.dbAsked["/me"], r.Probe.Evidence)
	}
	if !strings.Contains(r.Probe.HTTP.Body, `"name":"ordinary"`) {
		t.Fatalf("an ordinary field was masked: %s", r.Probe.HTTP.Body)
	}
}

// A masked value too short for the redactor to mask everywhere is not held, whole or after its scheme; one the answer
// shows as it is (an id) is the worker's to read.
func TestAValueTooShortToMaskIsNotHeld(t *testing.T) {
	for name, value := range map[string]string{"whole": "ab12cd", "after its scheme": "Bearer ab12cd"} {
		t.Run(name, func(t *testing.T) {
			h, app, c := derivedHarness(t, memberLogin())
			app.answers["/session"] = `{"accessToken":"` + value + `"}`
			c.RememberKnown(claims.LoginLocalLabel, "ab12cd")
			c.SetRedactor(h.a.claimRedactor(c))
			if r := h.playHeld(t, derivedStep(heldLogin, "/session", "", "", true)); r.Held != nil || strings.Contains(r.Probe.HTTP.Body, "ab12cd") {
				t.Fatalf("held %q, body %s", r.Held, r.Probe.HTTP.Body)
			}
			if _, ok := c.HeldOf(heldLogin, "token"); ok {
				t.Fatal("the claim keeps a value it does not mask")
			}
		})
	}
}

// A value the claim no longer holds counts as a credential: the request is refused, and nothing is asked beside it.
func TestAFillTheClaimDoesNotHoldCountsAsACredential(t *testing.T) {
	h, _, c := derivedHarness(t)
	h.playHeld(t, derivedStep(heldLogin, "/session", "", "", true))
	c.DropSessions()
	if !probeCarriesCredential(c, derivedStep(heldCall, "/me", "", heldLogin, false)) {
		t.Fatal("a value dropped by a reset reads as anonymous")
	}
}
