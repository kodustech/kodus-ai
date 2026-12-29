package agent

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"strings"
	"sync"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/observer"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

const (
	heldLogin = "aa1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a01"
	heldCall  = "aa1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a02"
	heldReset = "aa1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a03"
	heldAgain = "aa1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a04"
)

func syntheticJWT(sub string) string {
	enc := func(s string) string { return base64.RawURLEncoding.EncodeToString([]byte(s)) }
	return enc(`{"alg":"HS256","typ":"JWT"}`) + "." + enc(`{"sub":"`+sub+`","iat":1700000000}`) + "." + enc("synthetic-signature-of-"+sub)
}

// signInApp is an app with a sign-in and a guarded route that echoes what it was sent, as a careless one would.
type signInApp struct {
	mu              sync.Mutex
	during          func() // runs while the app answers a sign-in
	access, refresh string
	sent            []protocol.HTTPProbe
}

func (o *signInApp) Run(_ context.Context, frame []byte) (*protocol.StepResultBody, string, error) {
	m, err := protocol.Decode(frame)
	if err != nil {
		return nil, "", err
	}
	b := m.Body.(*protocol.ProbeRunBody)
	http := *b.Probe.Spec.HTTP
	o.mu.Lock()
	o.sent = append(o.sent, http)
	o.mu.Unlock()
	var body string
	status, headers := int64(200), map[string]string{"content-type": "application/json"}
	switch auth := http.Headers["Authorization"]; {
	case http.Path == "/token":
		headers["content-type"], body = "text/plain", o.access+"\n"
	case http.Path == "/login":
		if o.during != nil {
			o.during()
		}
		body = `{"data":{"accessToken":"` + o.access + `","refreshToken":"` + o.refresh + `"},"id":7}`
	case auth == "Bearer "+o.access:
		headers["x-echo"] = auth
		body = `{"ok":true,"count":7,"echo":"` + auth + `","path":"` + http.Path + `"}`
	default:
		status, body = 401, `{"error":"unauthorized"}`
	}
	return &protocol.StepResultBody{
		StepID: b.StepID, Executor: protocol.ExecutorObserver, ImageID: "x", VMHealth: protocol.VMHealthOk, Held: []string{"forged"},
		Probe: &protocol.ProbeResult{StepID: b.StepID, ImageID: "x", Transport: protocol.ProbeResultTransportOk, HTTP: &protocol.ProbeResultHTTP{Status: status, Headers: headers, Body: body}, Requests: []protocol.RequestLogEntry{}},
	}, "", nil
}

func (o *signInApp) requests() []protocol.HTTPProbe {
	o.mu.Lock()
	defer o.mu.Unlock()
	return append([]protocol.HTTPProbe(nil), o.sent...)
}

func (o *signInApp) last(t *testing.T) protocol.HTTPProbe {
	t.Helper()
	sent := o.requests()
	if len(sent) == 0 {
		t.Fatal("nothing was sent")
	}
	return sent[len(sent)-1]
}

func heldHarness(t *testing.T, accepts ...string) (*harness, *signInApp) {
	app := &signInApp{access: syntheticJWT("access"), refresh: syntheticJWT("refresh")}
	h := newHarness(t, func(c *Config) {
		c.Observers = func(context.Context, ClaimInfo, []observer.Target) (observer.Client, error) { return app, nil }
	})
	h.a.accepts = protocol.Accepted(&protocol.AckBody{Accepts: accepts})
	h.ready("claim-1")
	return h, app
}

func heldKeyPath(keys ...string) []protocol.ProbeRunBodyHoldCaptureItemPathItem {
	var out []protocol.ProbeRunBodyHoldCaptureItemPathItem
	for _, k := range keys {
		out = append(out, protocol.ProbeRunBodyHoldCaptureItemPathItem{Key: ptr(k)})
	}
	return out
}

func heldProbe(step, service, path string, headers map[string]string, hold *protocol.ProbeRunBodyHold) *protocol.ProbeRunBody {
	b := evidenceProbe(nil)
	b.StepID, b.Hold = step, hold
	b.Probe.Spec.HTTP.Path, b.Probe.Spec.HTTP.Headers, b.Probe.Spec.HTTP.Target.Service = path, headers, service
	return b
}

func (h *harness) playHeld(t *testing.T, b *protocol.ProbeRunBody) *protocol.StepResultBody {
	t.Helper()
	if err := h.handle("claim-1", protocol.MessageTypeProbeRun, b); err != nil {
		t.Fatal(err)
	}
	return h.conn.next(t, isResult(b.StepID)).(*protocol.StepResultBody)
}

func signIn() *protocol.ProbeRunBody {
	return heldProbe(heldLogin, "api", "/login", nil, &protocol.ProbeRunBodyHold{Capture: []protocol.ProbeRunBodyHoldCaptureItem{
		{Name: "token", Path: heldKeyPath("data", "accessToken")},
		{Name: "refresh", Path: heldKeyPath("data", "refreshToken")},
		{Name: "id", Path: heldKeyPath("id")},
		{Name: "none", Path: heldKeyPath("data", "missing")},
	}})
}

func guarded(step, service, from string) *protocol.ProbeRunBody {
	return heldProbe(step, service, "/me?t={{token}}&o={{other}}", map[string]string{"Authorization": "Bearer {{token}}"}, &protocol.ProbeRunBodyHold{Fill: []protocol.ProbeRunBodyHoldFillItem{{Name: "token", From: from}}})
}

func assertNoToken(t *testing.T, app *signInApp, r *protocol.StepResultBody) {
	t.Helper()
	text, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	for _, v := range []string{app.access, app.refresh, strings.Split(app.access, ".")[2]} {
		if strings.Contains(string(text), v) {
			t.Fatal("a token left the cell")
		}
	}
}

func TestAHeldTokenSignsTheNextProbeInAndNeverLeavesTheCell(t *testing.T) {
	h, app := heldHarness(t, protocol.FeatureHeldValues)
	login := h.playHeld(t, signIn())
	if strings.Join(login.Held, ",") != "token,refresh" {
		t.Fatalf("held %q: the two tokens only, never the id, a missing path or the observer's word", login.Held)
	}
	assertNoToken(t, app, login)
	if !strings.Contains(login.Probe.HTTP.Body, `"id":7`) {
		t.Fatal("an id was masked")
	}

	me := h.playHeld(t, guarded(heldCall, "api", heldLogin))
	if me.Probe == nil || me.Probe.HTTP.Status != 200 {
		t.Fatal("the guarded route did not answer 200")
	}
	if got := app.last(t); got.Headers["Authorization"] != "Bearer "+app.access || !strings.Contains(got.Path, "o={{other}}") {
		t.Fatal("the token was not written into the request, or another placeholder was")
	}
	assertNoToken(t, app, me)
	if !strings.Contains(me.Probe.HTTP.Body, `"count":7`) {
		t.Fatal("an ordinary number was masked")
	}
}

// A route may answer the token itself, as text (an identity token, a one-line key): the whole answer is the value.
func TestABareTokenAnswerIsHeldWhole(t *testing.T) {
	h, app := heldHarness(t, protocol.FeatureHeldValues)
	r := h.playHeld(t, heldProbe(heldLogin, "api", "/token", nil, &protocol.ProbeRunBodyHold{Capture: []protocol.ProbeRunBodyHoldCaptureItem{
		{Name: "token", Path: []protocol.ProbeRunBodyHoldCaptureItemPathItem{}},
		{Name: "none", Path: heldKeyPath("token")},
	}}))
	if strings.Join(r.Held, ",") != "token" {
		t.Fatalf("held %q: the whole text only", r.Held)
	}
	assertNoToken(t, app, r)
	me := h.playHeld(t, guarded(heldCall, "api", heldLogin))
	if me.Probe == nil || me.Probe.HTTP.Status != 200 {
		t.Fatal("the guarded route did not answer 200")
	}
	assertNoToken(t, app, me)
}

func TestAHeldTokenGoesOnlyToTheServiceAndTheMachineStateThatIssuedIt(t *testing.T) {
	h, app := heldHarness(t, protocol.FeatureHeldValues)
	h.playHeld(t, signIn())
	for name, b := range map[string]*protocol.ProbeRunBody{
		"another service":          guarded(heldCall, "db", heldLogin),
		"a step that held nothing": guarded(heldReset, "api", heldAgain),
	} {
		if r := h.playHeld(t, b); r.Probe != nil {
			t.Fatalf("%s: answered", name)
		}
	}
	c, _ := h.a.claims.Get("claim-1")
	c.DropSessions() // what machine.reset does first
	if r := h.playHeld(t, guarded(heldAgain, "api", heldLogin)); r.Probe != nil {
		t.Fatal("after a reset: answered")
	}
	if sent := app.requests(); len(sent) != 1 {
		t.Fatalf("%d refused probes reached the app", len(sent)-1)
	}
	// The token of the old state may still be in a log: it stays masked.
	if text, _ := redactorOf(c).String("log " + app.access); strings.Contains(text, app.access) {
		t.Fatal("the mask was dropped with the value")
	}
}

func TestATokenAnsweredAcrossAResetIsNotKeptAndStaysMasked(t *testing.T) {
	h, app := heldHarness(t, protocol.FeatureHeldValues)
	c, _ := h.a.claims.Get("claim-1")
	app.during = c.DropSessions // machine.reset, while the sign-in is still being answered
	login := h.playHeld(t, signIn())
	if len(login.Held) != 0 {
		t.Fatalf("held %q of the state before the reset", login.Held)
	}
	assertNoToken(t, app, login)
	if r := h.playHeld(t, guarded(heldCall, "api", heldLogin)); r.Probe != nil {
		t.Fatal("a token of the state before the reset was sent")
	}
	app.during = nil
	if r := h.playHeld(t, func() *protocol.ProbeRunBody { b := signIn(); b.StepID = heldAgain; return b }()); len(r.Held) != 2 {
		t.Fatalf("held %q after the reset", r.Held)
	}
}

func TestAnOlderHubIsSentNoHeldNames(t *testing.T) {
	h, app := heldHarness(t)
	r := h.playHeld(t, signIn())
	if r.Held != nil {
		t.Fatalf("held %q for a hub that does not take the field", r.Held)
	}
	assertNoToken(t, app, r)
}

func TestAFilledValueIsNeverExpandedAgain(t *testing.T) {
	h, app := heldHarness(t, protocol.FeatureHeldValues)
	app.access = syntheticJWT("x") + " {{refresh}}"
	h.playHeld(t, signIn())
	b := guarded(heldCall, "api", heldLogin)
	b.Hold.Fill = append(b.Hold.Fill, protocol.ProbeRunBodyHoldFillItem{Name: "refresh", From: heldLogin})
	h.playHeld(t, b)
	got := app.last(t)
	if strings.Contains(got.Headers["Authorization"], app.refresh) || strings.Contains(got.Path, " ") {
		t.Fatal("a filled value was expanded again")
	}
}
