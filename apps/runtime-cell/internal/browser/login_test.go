package browser

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/redact"
)

// Synthetic values, never a real credential.
const (
	loginEmail    = "qa@example.test"
	loginPassword = "synthetic-pass-0001"
)

func loginOf() *protocol.BrowserProbeLogin {
	return &protocol.BrowserProbeLogin{
		Path: "/login", EmailSelector: "#email", PasswordSelector: "#password", SubmitSelector: "button", SignedInSelector: "#me",
		Email: loginEmail, Password: loginPassword,
	}
}

func loginProbe(mod func(*protocol.BrowserProbeLogin)) protocol.BrowserProbe {
	p := ordersProbe()
	l := loginOf()
	if mod != nil {
		mod(l)
	}
	p.Login = l
	return p
}

func TestCheckHoldsTheLoginToTheClosedRules(t *testing.T) {
	if err := Check(loginProbe(nil)); err != nil {
		t.Fatalf("a valid login is accepted: %v", err)
	}
	for name, mod := range map[string]func(*protocol.BrowserProbeLogin){
		"off-app path":          func(l *protocol.BrowserProbeLogin) { l.Path = "//evil.example/" },
		"path reading the code": func(l *protocol.BrowserProbeLogin) { l.Path = "/.env.local" },
		"internal selector":     func(l *protocol.BrowserProbeLogin) { l.EmailSelector = "internal:text=x" },
		"empty selector":        func(l *protocol.BrowserProbeLogin) { l.SubmitSelector = "" },
		"short password":        func(l *protocol.BrowserProbeLogin) { l.Password = "short" },
		"multi-line email":      func(l *protocol.BrowserProbeLogin) { l.Email = "a\nb@example.test" },
	} {
		err := Check(loginProbe(mod))
		if err == nil {
			t.Fatalf("%s: want a refusal", name)
		}
		if strings.Contains(err.Error(), loginPassword) {
			t.Fatalf("%s: the refusal names the credential: %v", name, err)
		}
	}
}

func TestTheJobCarriesTheLoginToTheRunner(t *testing.T) {
	body, err := Job(loginProbe(nil), 3000)
	if err != nil {
		t.Fatal(err)
	}
	var got struct {
		Login *protocol.BrowserProbeLogin `json:"login"`
	}
	if err := json.Unmarshal(body, &got); err != nil || got.Login == nil || *got.Login != *loginOf() {
		t.Fatalf("login not in the job: %s", body)
	}
	plain, _ := Job(ordersProbe(), 3000)
	if bytes.Contains(plain, []byte(`"login"`)) {
		t.Fatalf("a probe without login has none in its job: %s", plain)
	}
}

func TestTheRoundMasksTheLoginInEverythingItReturns(t *testing.T) {
	leak := "typed " + loginPassword + " for " + loginEmail
	r := &fakeRunner{stream: tarOf(t,
		entry{"result.json", resultWithNetwork(t, leak, false)},
	)}
	c := Capture{Runner: r, Redactor: redact.New()}
	level := protocol.EvidenceLevelLean
	out, err := c.Run(context.Background(), Request{Probe: loginProbe(nil), Spec: RunSpec{Port: 3000}, Evidence: &level, T0: t0})
	if err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(out)
	if bytes.Contains(b, []byte(loginPassword)) || bytes.Contains(b, []byte(loginEmail)) {
		t.Fatalf("the outcome holds the login: %s", b)
	}
}

func TestJobCarriesAnOpenSessionsStorageStateOnly(t *testing.T) {
	p := protocol.BrowserProbe{Kind: "browser", Steps: []protocol.BrowserStep{{Goto: &goRoot}}, Viewport: protocol.BrowserProbeViewport{Width: 800, Height: 600}, TimeoutMs: 20000}
	state := json.RawMessage(`{"cookies":[],"origins":[]}`)
	raw, err := jobFor(p, 3000, protocol.EvidenceLevelFull, nil, state, nil)
	if err != nil || !strings.Contains(string(raw), `"storageState":{"cookies":[],"origins":[]}`) {
		t.Fatalf("%v %s", err, raw)
	}
	raw, _ = jobFor(p, 3000, protocol.EvidenceLevelFull, nil, nil, nil)
	if strings.Contains(string(raw), "storageState") {
		t.Fatal("a probe without a session carries no state")
	}
	role := "admin"
	p.Role = &role
	if err := Check(p); err != nil {
		t.Fatal(err)
	}
	p.Login = &protocol.BrowserProbeLogin{}
	if Check(p) == nil {
		t.Fatal("role and login together")
	}
}

var goRoot = "/"

type capturingRunner struct{ job []byte }

func (r *capturingRunner) Run(_ context.Context, _ RunSpec, job []byte, _ io.Writer) error {
	r.job = job
	return errors.New("stop")
}

func TestExploreStartsFromTheSessionAndNeverSendsTheRoleToTheRunner(t *testing.T) {
	role := "admin"
	r := &capturingRunner{}
	req := protocol.BrowserExploreRequest{Role: &role, Steps: []protocol.BrowserExploreStep{{Goto: &goRoot}}, Viewport: protocol.BrowserProbeViewport{Width: 800, Height: 600}, TimeoutMs: 20000}
	state := json.RawMessage(`{"cookies":[{"name":"sid","value":"v","domain":"app.kody.internal"}],"origins":[]}`)
	_, _ = Explorer{Runner: r, StorageState: state}.Run(context.Background(), RunSpec{Port: 3000}, req)
	if !strings.Contains(string(r.job), `"storageState":{"cookies":[{"name":"sid"`) || strings.Contains(string(r.job), `"role"`) {
		t.Fatalf("job %s", r.job)
	}
}

func TestJobCarriesThePrivacyMaskOnlyWhenThereIsOne(t *testing.T) {
	p := protocol.BrowserProbe{Kind: "browser", Steps: []protocol.BrowserStep{{Goto: &goRoot}}, Viewport: protocol.BrowserProbeViewport{Width: 800, Height: 600}, TimeoutMs: 20000}
	raw, err := jobFor(p, 3000, protocol.EvidenceLevelFull, nil, nil, []string{"qa@example.test"})
	if err != nil || !strings.Contains(string(raw), `"privacyMask":["qa@example.test"]`) {
		t.Fatalf("%v %s", err, raw)
	}
	raw, _ = jobFor(p, 3000, protocol.EvidenceLevelFull, nil, nil, nil)
	if strings.Contains(string(raw), "privacyMask") {
		t.Fatal("a probe without an account carries no mask")
	}
}
