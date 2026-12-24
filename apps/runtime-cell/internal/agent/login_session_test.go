package agent

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/agent/claims"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/browser"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

const (
	loginEmail    = "qa-synthetic@example.test"
	loginPassword = "synthetic-pass-0001"
	cookieValue   = "synthetic-cookie-7788"
	bearerValue   = "Bearer synthetic-token-9911"
)

// fakeRunner answers the runner's login mode with a session.json and remembers the job it was given.
type fakeRunner struct {
	job     []byte
	session string
}

func (f *fakeRunner) Run(_ context.Context, _ browser.RunSpec, job []byte, out io.Writer) error {
	f.job = job
	var buf bytes.Buffer
	w := tar.NewWriter(&buf)
	_ = w.WriteHeader(&tar.Header{Name: "session.json", Mode: 0o600, Size: int64(len(f.session)), Typeflag: tar.TypeReg})
	_, _ = w.Write([]byte(f.session))
	_ = w.Close()
	_, err := out.Write(buf.Bytes())
	return err
}

const okSession = `{"ok":true,"authorization":"` + bearerValue + `","storageState":{"cookies":[{"name":"sid","value":"` + cookieValue + `","domain":"app.kody.internal"},{"name":"x","value":"other","domain":"evil.example"}],"origins":[]}}`

func loginClaim(t *testing.T, consumer protocol.Consumer, withBinding bool) (*Agent, *claims.Claim) {
	t.Helper()
	emailRef := "email-ref"
	bindings := []protocol.ClaimAcquireBodyEnvironmentBindingsItem{{Consumer: "probe", Name: "svc", Ref: "p", Version: 1, Header: ptr("X-Key"), Service: ptr("api")}}
	if withBinding {
		bindings = append(bindings, protocol.ClaimAcquireBodyEnvironmentBindingsItem{Consumer: protocol.ClaimAcquireBodyEnvironmentBindingsItemConsumerLogin, Name: "admin", Ref: "pin", Version: 1, EmailRef: &emailRef})
	}
	a := &Agent{cfg: Config{BindingReader: func(_ context.Context, _, _, key, _ string) (string, error) {
		if key == emailRef+"-v1" {
			return loginEmail, nil
		}
		return loginPassword, nil
	}}}
	c := claims.New("c1", protocol.ClaimAcquireBody{OrgID: "org", EnvironmentID: "env", Consumer: consumer, Expose: []protocol.Expose{{Kind: protocol.ExposeKindHTTP, Service: "web", Port: 3000}}, EnvironmentBindings: bindings}, slog.Default(), time.Now())
	c.BindingToken = "tok"
	c.MarkReady(time.Now(), nil)
	return a, c
}

func request(role string) protocol.SessionOpenRequest {
	fill := func(sel, v string) protocol.LoginStep { return protocol.LoginStep{Fill: []string{sel, v}} }
	return protocol.SessionOpenRequest{Role: role, TimeoutMs: 20000, Script: protocol.LoginScript{SignedIn: "#menu", Steps: []protocol.LoginStep{
		{Goto: ptr("/login")}, fill("#email", "{{kody:admin.email}}"), fill("#password", "{{kody:admin.password}}"), {Click: ptr("button")},
	}}}
}

func TestSessionOpenSwapsInCellAndKeepsTheSessionOutOfEverythingSent(t *testing.T) {
	a, c := loginClaim(t, protocol.ConsumerRuntime, true)
	r := &fakeRunner{session: okSession}
	a.cfg.BrowserExplore = r
	res := a.openSession(context.Background(), c, request("admin"))
	if res.Status != protocol.SessionOpenStatusOpen || len(res.Carries) != 2 {
		t.Fatalf("result %+v", res)
	}
	// The runner got the swapped values and the marked fields, nothing else.
	for _, want := range []string{loginEmail, loginPassword, `"secretFills":[{"step":1,"field":"email"},{"step":2,"field":"password"}]`} {
		if !strings.Contains(string(r.job), want) {
			t.Fatalf("job misses %q: %s", want, r.job)
		}
	}
	if strings.Contains(string(r.job), "kody:") {
		t.Fatal("placeholder left in the job")
	}
	// Canary: nothing the agent sends back holds a credential or a session value.
	frame, _ := json.Marshal(protocol.StepResultBody{Session: &res})
	for _, secret := range []string{loginEmail, loginPassword, cookieValue, "synthetic-token-9911"} {
		if strings.Contains(string(frame), secret) {
			t.Fatalf("%q in the step result", secret)
		}
		if s, n := c.Redactor().String("echo " + secret); n == 0 || strings.Contains(s, secret) {
			t.Fatalf("%q is not masked", secret)
		}
	}
}

func TestSessionOpenRefusals(t *testing.T) {
	a, c := loginClaim(t, protocol.ConsumerRuntime, true)
	a.cfg.BrowserExplore = &fakeRunner{session: okSession}
	code := func(r protocol.SessionOpenResult) protocol.SessionFailureCode {
		if r.Status != protocol.SessionOpenStatusFailed || r.Code == nil {
			t.Fatalf("not a failure: %+v", r)
		}
		return *r.Code
	}
	// A role with no login binding.
	if got := code(a.openSession(context.Background(), c, request("viewer"))); got != protocol.SessionFailureCodeCredentialUnavailable {
		t.Fatal(got)
	}
	// A fork or no-binding claim.
	a2, none := loginClaim(t, protocol.ConsumerRuntime, false)
	a2.cfg.BrowserExplore = &fakeRunner{session: okSession}
	if got := code(a2.openSession(context.Background(), none, request("admin"))); got != protocol.SessionFailureCodeCredentialUnavailable {
		t.Fatal(got)
	}
	// A placeholder of another role is refused before the runner runs.
	req := request("admin")
	req.Script.Steps[1].Fill[1] = "{{kody:other.email}}"
	r := &fakeRunner{session: okSession}
	a.cfg.BrowserExplore = r
	if got := code(a.openSession(context.Background(), c, req)); got != protocol.SessionFailureCodePlaceholderRefused || r.job != nil {
		t.Fatal(got)
	}
	// The runner's closed code reaches the hub, with its step; an unknown one becomes runner_failed; no session is kept.
	for session, want := range map[string]protocol.SessionFailureCode{`{"ok":false,"code":"not_a_password_field","step":2}`: protocol.SessionFailureCodeNotAPasswordField, `{"ok":false,"code":"the page said: no"}`: protocol.SessionFailureCodeRunnerFailed} {
		a.cfg.BrowserExplore = &fakeRunner{session: session}
		res := a.openSession(context.Background(), c, request("admin"))
		if code(res) != want || strings.Contains(*(*string)(nil2(res.Code)), "page") {
			t.Fatal(res)
		}
		if _, ok := c.SessionOf("admin"); ok {
			t.Fatal("a failed sign-in left a session")
		}
	}
	// An unready claim cannot read the credential.
	a3, c3 := loginClaim(t, protocol.ConsumerRuntime, true)
	a3.cfg.BrowserExplore = &fakeRunner{session: okSession}
	c3.Release()
	if got := code(a3.openSession(context.Background(), c3, request("admin"))); got != protocol.SessionFailureCodeCredentialUnavailable {
		t.Fatal(got)
	}
}

func nil2(c *protocol.SessionFailureCode) *string { s := string(*c); return &s }

func TestSessionDrivesHTTPProbesOnlyForItsServiceAndBlanksSetCookie(t *testing.T) {
	a, c := loginClaim(t, protocol.ConsumerRuntime, true)
	a.cfg.BrowserExplore = &fakeRunner{session: okSession}
	probe := func(service string) *protocol.ProbeRunBody {
		return &protocol.ProbeRunBody{Probe: protocol.Probe{Spec: protocol.ProbeSpec{HTTP: &protocol.HTTPProbe{Role: ptr("admin"), Target: protocol.ProbeTarget{Service: service}, Headers: map[string]string{"cookie": "mine=1", "AUTHORIZATION": "Bearer model"}}}}}
	}
	if err := a.bindProbe(context.Background(), c, probe("web")); !errors.Is(err, errLoginNotOpen) {
		t.Fatalf("a probe before the session is open: %v", err)
	}
	if res := a.openSession(context.Background(), c, request("admin")); res.Status != protocol.SessionOpenStatusOpen {
		t.Fatal(res)
	}
	b := probe("web")
	if err := a.bindProbe(context.Background(), c, b); err != nil {
		t.Fatal(err)
	}
	h := b.Probe.Spec.HTTP
	if h.Role != nil || h.Headers["Cookie"] != "sid="+cookieValue || h.Headers["Authorization"] != bearerValue || len(h.Headers) != 2 {
		t.Fatalf("headers %v", h.Headers)
	}
	if err := a.bindProbe(context.Background(), c, probe("api")); !errors.Is(err, errLoginNotOpen) {
		t.Fatalf("another service got the session: %v", err)
	}
	res := &protocol.StepResultBody{Probe: &protocol.ProbeResult{HTTP: &protocol.ProbeResultHTTP{Headers: map[string]string{"Set-Cookie": "sid=rotated-value", "X": "y"}}}}
	if !mayRotate(c, probe("web")) || mayRotate(c, &protocol.ProbeRunBody{}) {
		t.Fatal("a session probe is not recognised")
	}
	blankSetCookie(res)
	if strings.Contains(res.Probe.HTTP.Headers["Set-Cookie"], "rotated") || res.Probe.HTTP.Headers["X"] != "y" {
		t.Fatal(res.Probe.HTTP.Headers)
	}
	// The release drops it.
	c.Release()
	if _, ok := c.SessionOf("admin"); ok {
		t.Fatal("session outlived the claim")
	}
}

func TestSessionDropsOnReset(t *testing.T) {
	_, c := loginClaim(t, protocol.ConsumerRuntime, true)
	c.SetSession("admin", &claims.Session{Service: "web"})
	c.DropSessions()
	if _, ok := c.SessionOf("admin"); ok {
		t.Fatal("kept")
	}
}

func TestOnlyCredentialProbesSkipDBEvidence(t *testing.T) {
	_, c := loginClaim(t, protocol.ConsumerRuntime, true)
	with := func(role *string) *protocol.ProbeRunBody {
		return &protocol.ProbeRunBody{Probe: protocol.Probe{Spec: protocol.ProbeSpec{HTTP: &protocol.HTTPProbe{Role: role, Target: protocol.ProbeTarget{Service: "web"}}}}}
	}
	for role, want := range map[string]bool{"admin": true, "svc": true, "nobody": false} {
		if got := probeCarriesCredential(c, with(ptr(role))); got != want {
			t.Fatalf("%s: %v", role, got)
		}
	}
	if probeCarriesCredential(c, with(nil)) || probeCarriesCredential(c, &protocol.ProbeRunBody{}) {
		t.Fatal("a probe with no role carries no credential")
	}
}

func TestLoginSessionsFeatureNeedsTheBrowserRunnerAndTheVault(t *testing.T) {
	for _, tc := range []struct{ browser, vault bool }{{false, false}, {true, false}, {false, true}, {true, true}} {
		h := newHarness(t, func(c *Config) {
			if tc.browser {
				c.BrowserExplore = &explorationRunner{}
			}
			if tc.vault {
				c.BindingReader = func(context.Context, string, string, string, string) (string, error) { return "", nil }
			}
		})
		if got := slices.Contains(h.a.Hello().Features, protocol.FeatureLoginSessions); got != (tc.browser && tc.vault) {
			t.Fatalf("browser %v vault %v: named %v", tc.browser, tc.vault, got)
		}
	}
}

func TestExplorationOfALoginClaimIsAllowedOnlyWhenEveryBindingIsALogin(t *testing.T) {
	_, mixed := loginClaim(t, protocol.ConsumerRuntime, true) // a probe binding and a login binding
	if onlyLoginBindings(mixed) {
		t.Fatal("a probe binding's credential-bearing evidence is not isolated")
	}
	emailRef := "email-ref"
	only := claims.New("c2", protocol.ClaimAcquireBody{Consumer: protocol.ConsumerRuntime, EnvironmentBindings: []protocol.ClaimAcquireBodyEnvironmentBindingsItem{{Consumer: protocol.ClaimAcquireBodyEnvironmentBindingsItemConsumerLogin, Name: "admin", Ref: "p", Version: 1, EmailRef: &emailRef}}}, slog.Default(), time.Now())
	if !onlyLoginBindings(only) {
		t.Fatal("login bindings alone")
	}
}

func TestSessionValuesInLocalStorageAreMaskedAndShortValuesAreNot(t *testing.T) {
	a, c := loginClaim(t, protocol.ConsumerRuntime, true)
	const stored = "synthetic-localstorage-jwt-4455"
	a.cfg.BrowserExplore = &fakeRunner{session: `{"ok":true,"storageState":{"cookies":[{"name":"sid","value":"` + cookieValue + `","domain":"app.kody.internal"},{"name":"lang","value":"en","domain":"app.kody.internal"}],"origins":[{"origin":"http://app.kody.internal","localStorage":[{"name":"token","value":"` + stored + `"},{"name":"theme","value":"dark"}]}]}}`}
	if res := a.openSession(context.Background(), c, request("admin")); res.Status != protocol.SessionOpenStatusOpen {
		t.Fatalf("result %+v", res)
	}
	if s, n := c.Redactor().String("token " + stored); n == 0 || strings.Contains(s, stored) {
		t.Fatalf("localStorage value is not masked: %q", s)
	}
	// A short value is not a secret; masking it would blank every "en" and "dark" in the evidence.
	if s, _ := c.Redactor().String("lang en, theme dark"); s != "lang en, theme dark" {
		t.Fatalf("short values were masked: %q", s)
	}
}

func TestTheCellReadsTheEmailFromTheVaultNotFromTheBinding(t *testing.T) {
	a, c := loginClaim(t, protocol.ConsumerRuntime, true)
	var read []string
	inner := a.cfg.BindingReader
	a.cfg.BindingReader = func(ctx context.Context, org, env, key, tok string) (string, error) {
		read = append(read, key)
		return inner(ctx, org, env, key, tok)
	}
	r := &fakeRunner{session: okSession}
	a.cfg.BrowserExplore = r
	if res := a.openSession(context.Background(), c, request("admin")); res.Status != protocol.SessionOpenStatusOpen {
		t.Fatalf("result %+v", res)
	}
	if !slices.Contains(read, "email-ref-v1") || !strings.Contains(string(r.job), loginEmail) {
		t.Fatalf("the email was not read from the vault: %v", read)
	}
	// The binding the hub sent holds no email: its JSON carries the reference only.
	raw, _ := json.Marshal(c.Acquire.EnvironmentBindings)
	if strings.Contains(string(raw), loginEmail) || !strings.Contains(string(raw), `"emailRef":"email-ref"`) {
		t.Fatalf("binding %s", raw)
	}
	if s, n := c.Redactor().String("hello " + loginEmail); n == 0 || strings.Contains(s, loginEmail) {
		t.Fatalf("the email is not masked: %q", s)
	}
	// A vault that cannot give the email fails the sign-in as an unavailable credential.
	a.cfg.BindingReader = func(ctx context.Context, org, env, key, tok string) (string, error) {
		if key == "email-ref-v1" {
			return "", errBinding
		}
		return inner(ctx, org, env, key, tok)
	}
	if res := a.openSession(context.Background(), c, request("admin")); res.Status != protocol.SessionOpenStatusFailed || *res.Code != protocol.SessionFailureCodeCredentialUnavailable {
		t.Fatalf("result %+v", res)
	}
}

func TestNestedJSONTokensInLocalStorageAreMasked(t *testing.T) {
	a, c := loginClaim(t, protocol.ConsumerRuntime, true)
	const access, refresh, deep = "nested-access-token-1122", "nested-refresh-token-3344", "double-encoded-token-5566"
	stored := `{"state":{"auth":{"accessToken":"` + access + `","refresh":["` + refresh + `"]},"inner":"{\"jwt\":\"` + deep + `\"}"},"lang":"en"}`
	b, _ := json.Marshal(stored)
	a.cfg.BrowserExplore = &fakeRunner{session: `{"ok":true,"storageState":{"cookies":[],"origins":[{"origin":"http://app.kody.internal","localStorage":[{"name":"persist","value":` + string(b) + `}]}]}}`}
	if res := a.openSession(context.Background(), c, request("admin")); res.Status != protocol.SessionOpenStatusOpen {
		t.Fatalf("result %+v", res)
	}
	for _, leaf := range []string{access, refresh, deep} {
		if s, n := c.Redactor().String("echo " + leaf); n == 0 || strings.Contains(s, leaf) {
			t.Fatalf("%q is not masked: %q", leaf, s)
		}
	}
	if s, _ := c.Redactor().String("lang en"); s != "lang en" {
		t.Fatalf("a short leaf was masked: %q", s)
	}
}

func TestRotatedTokensAreMaskedBeforeTheStepResultLeaves(t *testing.T) {
	a, c := loginClaim(t, protocol.ConsumerRuntime, true)
	a.cfg.BrowserExplore = &fakeRunner{session: okSession}
	if res := a.openSession(context.Background(), c, request("admin")); res.Status != protocol.SessionOpenStatusOpen {
		t.Fatal(res)
	}
	const rotated, second, access, refresh = "rotated-session-cookie-77", "second-cookie-value-88", "rotated-access-token-99", "rotated-refresh-token-00"
	res := &protocol.StepResultBody{Probe: &protocol.ProbeResult{HTTP: &protocol.ProbeResultHTTP{
		Headers: map[string]string{"Set-Cookie": "sid=" + rotated + "; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT, csrf=" + second + "; Path=/"},
		Body:    `{"data":{"access_token":"` + access + `","tokens":{"refresh":"` + refresh + `"},"name":"plain-name-here"}}`,
	}}}
	a.rememberRotated(c, res)
	blankSetCookie(res)
	frame, _ := json.Marshal(res)
	a.redactOutbound(c, res)
	out, _ := json.Marshal(res)
	for _, v := range []string{rotated, second, access, refresh} {
		if strings.Contains(string(out), v) {
			t.Fatalf("%q left the cell: %s (before redaction %s)", v, out, frame)
		}
	}
	if !strings.Contains(string(out), "plain-name-here") {
		t.Fatal("a plain field was masked")
	}
	// A truncated body that no longer parses is read as text.
	cut := &protocol.StepResultBody{Probe: &protocol.ProbeResult{HTTP: &protocol.ProbeResultHTTP{Headers: map[string]string{}, Body: `{"id_token":"cut-body-token-1234","rest":[`}}}
	a.rememberRotated(c, cut)
	a.redactOutbound(c, cut)
	if strings.Contains(cut.Probe.HTTP.Body, "cut-body-token-1234") {
		t.Fatal(cut.Probe.HTTP.Body)
	}
}

func TestSessionCookiesHonourPathAndExpiry(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	jar := []claims.SessionCookie{
		{Name: "all", Value: "1", Domain: "app.kody.internal", Path: "/"},
		{Name: "api", Value: "2", Domain: "app.kody.internal", Path: "/api"},
		{Name: "admin", Value: "3", Domain: ".app.kody.internal", Path: "/admin/"},
		{Name: "old", Value: "4", Domain: "app.kody.internal", Path: "/", Expires: float64(now.Unix() - 10)},
		{Name: "live", Value: "5", Domain: "app.kody.internal", Path: "/", Expires: float64(now.Unix() + 3600)},
		{Name: "elsewhere", Value: "6", Domain: "evil.example", Path: "/"},
		{Name: "apix", Value: "7", Domain: "app.kody.internal", Path: "/ap"},
	}
	names := func(path string) string {
		var out []string
		for _, ck := range cookiesFor(jar, &protocol.HTTPProbe{Path: path, Target: protocol.ProbeTarget{Service: "web"}}, now) {
			out = append(out, ck.Name)
		}
		return strings.Join(out, ",")
	}
	for path, want := range map[string]string{
		"/":              "all,live",
		"/api/users?x=1": "api,all,live",
		"/apiary":        "all,live",
		"/admin/users":   "admin,all,live",
		"/admin":         "all,live",
		"/ap/x":          "apix,all,live",
	} {
		if got := names(path); got != want {
			t.Fatalf("%s: got %s want %s", path, got, want)
		}
	}
}

// The signed-in user an SPA persists (localStorage.user, redux-persist) stays readable after the session opens: a
// change to that user's name in /api/me must show on the PR side. Its token, and a Firebase token kept in IndexedDB,
// are masked.
func TestASessionMasksStoredTokensButNotTheStoredProfile(t *testing.T) {
	a, c := loginClaim(t, protocol.ConsumerRuntime, true)
	user, _ := json.Marshal(`{"name":"Maria Silva","org":"Acme Corporation","token":"synthetic-user-token-0001"}`)
	fb := `{"fbase_key":"firebase:authUser:k:[DEFAULT]","value":{"displayName":"Maria Silva","stsTokenManager":{"accessToken":"synthetic-firebase-0001"}}}`
	a.cfg.BrowserExplore = &fakeRunner{session: `{"ok":true,"storageState":{"cookies":[],"origins":[{"origin":"http://app.kody.internal",` +
		`"localStorage":[{"name":"user","value":` + string(user) + `}],` +
		`"indexedDB":[{"name":"firebaseLocalStorageDb","version":1,"stores":[{"name":"firebaseLocalStorage","records":[{"key":"k","value":` + fb + `}]}]}]}]}}`}
	if res := a.openSession(context.Background(), c, request("admin")); res.Status != protocol.SessionOpenStatusOpen {
		t.Fatalf("result %+v", res)
	}
	for _, secret := range []string{"synthetic-user-token-0001", "synthetic-firebase-0001"} {
		if s, n := c.Redactor().String("echo " + secret); n == 0 || strings.Contains(s, secret) {
			t.Fatalf("%q is not masked: %q", secret, s)
		}
	}
	if s, _ := c.Redactor().String(`{"name":"Maria Silva","org":"Acme Corporation"}`); s != `{"name":"Maria Silva","org":"Acme Corporation"}` {
		t.Fatalf("the stored profile was masked: %q", s)
	}
}
