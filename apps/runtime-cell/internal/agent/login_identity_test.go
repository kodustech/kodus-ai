package agent

import (
	"context"
	"encoding/json"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/agent/claims"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/redact"
)

const (
	mixedEmail = "QA.Synthetic@Example.test"
	mixedLocal = "QA.Synthetic"
)

// The account's email is masked whatever case the app shows it in, and so is the local part an app greets a user by.
func TestLoginIdentityIsMaskedInAnyCaseAndByLocalPart(t *testing.T) {
	a, c := loginClaim(t, protocol.ConsumerRuntime, true)
	a.cfg.BindingReader = func(_ context.Context, _, _, key, _ string) (string, error) {
		if key == "email-ref-v1" {
			return mixedEmail, nil
		}
		return loginPassword, nil
	}
	a.cfg.BrowserExplore = &fakeRunner{session: okSession}
	if res := a.openSession(context.Background(), c, request("admin")); res.Status != protocol.SessionOpenStatusOpen {
		t.Fatalf("session %+v", res)
	}
	for _, text := range []string{
		"signed in as " + mixedEmail, "signed in as " + strings.ToLower(mixedEmail), "SIGNED IN AS " + strings.ToUpper(mixedEmail),
		"Hello " + mixedLocal, "Hello " + strings.ToLower(mixedLocal), "Hello " + strings.ToUpper(mixedLocal), "mailto:" + strings.ToLower(mixedLocal) + "%40example.test",
	} {
		if out, n := c.Redactor().String(text); n == 0 || strings.Contains(strings.ToLower(out), "synthetic") {
			t.Fatalf("%q was not masked: %q", text, out)
		}
	}
	if out, _ := c.Redactor().String("a qa line"); out != "a qa line" {
		t.Fatalf("a short word was masked: %q", out)
	}
}

// The runner's privacy mask of a browser probe and of an exploration carries the email as saved and its local part
// once each (the runner reads them in any letter case), through the production path (a session opened by the cell, then
// the frames).
func TestPrivacyMaskOfProbesAndExplorationsCarriesTheLocalPart(t *testing.T) {
	probeRunner, exploreRunner := &rotatingRunner{}, &explorationRunner{}
	h := newHarness(t, func(c *Config) {
		c.Browser = probeRunner
		c.BrowserExplore = &fakeRunner{session: okSession}
		c.BindingReader = mixedCaseReader
	})
	probeRunner.t0 = h.clk.Now()
	h.a.accepts = protocol.Accepted(&protocol.AckBody{Accepts: []string{protocol.FeatureBrowser, protocol.FeatureBrowserExplore, protocol.FeatureLoginSessions}})
	h.ready("claim-1", withApp, withLoginBinding)
	c, _ := h.a.claims.Get("claim-1")
	if res := h.a.openSession(context.Background(), c, request("admin")); res.Status != protocol.SessionOpenStatusOpen {
		t.Fatalf("session %+v", res)
	}
	want := []string{mixedLocal, mixedEmail}
	check := func(what string, job []byte) {
		t.Helper()
		var decoded struct{ PrivacyMask []string }
		if err := json.Unmarshal(job, &decoded); err != nil {
			t.Fatal(err)
		}
		if !slices.Equal(decoded.PrivacyMask, want) {
			t.Fatalf("%s: privacyMask %q, want %q once each, sorted", what, decoded.PrivacyMask, want)
		}
	}
	probe := browserProbeRun(&protocol.EvidenceRequest{Capture: []protocol.EvidenceCapture{protocol.EvidenceCaptureBrowser}})
	probe.Probe.Spec.Browser.Role = ptr("admin")
	if err := h.handle("claim-1", protocol.MessageTypeProbeRun, probe); err != nil {
		t.Fatal(err)
	}
	h.conn.next(t, isResult(step1))
	check("probe", probeRunner.job)

	h.a.cfg.BrowserExplore = exploreRunner
	explore := explorationBody()
	explore.StepID = step2
	explore.Request.Role = ptr("admin")
	if err := h.handle("claim-1", protocol.MessageTypeBrowserExplore, explore); err != nil {
		t.Fatal(err)
	}
	h.conn.next(t, isResult(step2))
	exploreRunner.mu.Lock()
	defer exploreRunner.mu.Unlock()
	check("exploration", exploreRunner.job)
}

// A step that sees the role's identity flag set must find the email already masked: the flag goes up only after the
// redactor that holds the email is in place. The hook runs while each redactor is built, when the claim still holds
// the previous one.
func TestLoginIdentityFlagGoesUpAfterTheRedactorSwap(t *testing.T) {
	for name, run := range map[string]func(a *Agent, c *claims.Claim){
		"register": func(a *Agent, c *claims.Claim) { a.registerLoginIdentities(context.Background(), c) },
		"open": func(a *Agent, c *claims.Claim) {
			a.cfg.BrowserExplore = &fakeRunner{session: okSession}
			if res := a.openSession(context.Background(), c, request("admin")); res.Status != protocol.SessionOpenStatusOpen {
				t.Fatalf("session %+v", res)
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			a, c := loginClaim(t, protocol.ConsumerRuntime, true)
			var stale []string
			a.cfg.ClaimSecrets = func(ClaimInfo) []redact.Known {
				if c.LoginIdentityKnown("admin") {
					if out, _ := c.Redactor().String(strings.ToUpper(loginEmail)); strings.Contains(strings.ToLower(out), strings.ToLower(loginEmail)) {
						stale = append(stale, "flag set while the claim's redactor did not mask the email")
					}
				}
				return nil
			}
			run(a, c)
			if !c.LoginIdentityKnown("admin") {
				t.Fatal("the identity flag was never set")
			}
			if out, _ := c.Redactor().String("as " + strings.ToUpper(loginEmail)); strings.Contains(strings.ToLower(out), strings.ToLower(loginEmail)) {
				t.Fatalf("email not masked: %q", out)
			}
			if len(stale) > 0 {
				t.Fatal(stale[0])
			}
		})
	}
}

// A `probe` binding is only ever applied by bindProbe, to the headers of an HTTP probe the cell sends itself. The
// browser of a browser probe gets the session and the privacy mask: its job carries no probe binding's header or value,
// and the cell never reads the binding for it. (The egress injector swaps only the claim's org secrets, not bindings.)
func TestBrowserProbeGetsNoProbeBinding(t *testing.T) {
	const probeSecret = "probe-secret-value-9999"
	var mu sync.Mutex
	var reads []string
	runner := &rotatingRunner{}
	h := newHarness(t, func(c *Config) {
		c.Browser = runner
		c.BrowserExplore = &fakeRunner{session: okSession}
		c.BindingReader = func(ctx context.Context, org, env, key, tok string) (string, error) {
			mu.Lock()
			reads = append(reads, key)
			mu.Unlock()
			if key == "probe-ref-v1" {
				return probeSecret, nil
			}
			return mixedCaseReader(ctx, org, env, key, tok)
		}
	})
	runner.t0 = h.clk.Now()
	h.a.accepts = protocol.Accepted(&protocol.AckBody{Accepts: []string{protocol.FeatureBrowser, protocol.FeatureBrowserExplore, protocol.FeatureLoginSessions}})
	h.ready("claim-1", withApp, func(b *protocol.ClaimAcquireBody) {
		withLoginBinding(b)
		b.EnvironmentBindings = append(b.EnvironmentBindings, protocol.ClaimAcquireBodyEnvironmentBindingsItem{Consumer: "probe", Name: "api", Ref: "probe-ref", Version: 1, Header: ptr("X-Probe-Key"), Service: ptr("app")})
	})
	c, _ := h.a.claims.Get("claim-1")
	if res := h.a.openSession(context.Background(), c, request("admin")); res.Status != protocol.SessionOpenStatusOpen {
		t.Fatalf("session %+v", res)
	}
	probe := browserProbeRun(&protocol.EvidenceRequest{Capture: []protocol.EvidenceCapture{protocol.EvidenceCaptureBrowser}})
	probe.Probe.Spec.Browser.Role = ptr("admin")
	if err := h.handle("claim-1", protocol.MessageTypeProbeRun, probe); err != nil {
		t.Fatalf("a browser probe on a claim with a probe binding was refused: %v", err)
	}
	h.conn.next(t, isResult(step1))
	if strings.Contains(string(runner.job), probeSecret) || strings.Contains(strings.ToLower(string(runner.job)), "x-probe-key") {
		t.Fatalf("the browser job carries the probe binding: %s", runner.job)
	}
	mu.Lock()
	defer mu.Unlock()
	if slices.Contains(reads, "probe-ref-v1") {
		t.Fatalf("the probe binding was read for a browser probe: %v", reads)
	}
}
