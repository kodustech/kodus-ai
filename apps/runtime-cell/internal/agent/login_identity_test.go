package agent

import (
	"context"
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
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

// The runner's privacy mask of a browser probe and of an exploration carries the email in every case and its local
// part, through the production path (a session opened by the cell, then the frames).
func TestPrivacyMaskOfProbesAndExplorationsCarriesTheLocalPart(t *testing.T) {
	probeRunner, exploreRunner := &rotatingRunner{}, &explorationRunner{}
	h := newHarness(t, func(c *Config) {
		c.Browser = probeRunner
		c.BrowserExplore = &fakeRunner{session: okSession}
		c.BindingReader = func(_ context.Context, _, _, key, _ string) (string, error) {
			if key == "email-pin-v1" {
				return mixedEmail, nil
			}
			return loginPassword, nil
		}
	})
	probeRunner.t0 = h.clk.Now()
	h.a.accepts = protocol.Accepted(&protocol.AckBody{Accepts: []string{protocol.FeatureBrowser, protocol.FeatureBrowserExplore, protocol.FeatureLoginSessions}})
	h.ready("claim-1", withApp, func(b *protocol.ClaimAcquireBody) {
		b.BindingToken = ptr("claim-token-0001")
		b.EnvironmentBindings = []protocol.ClaimAcquireBodyEnvironmentBindingsItem{loginBinding()}
	})
	c, _ := h.a.claims.Get("claim-1")
	if res := h.a.openSession(context.Background(), c, request("admin")); res.Status != protocol.SessionOpenStatusOpen {
		t.Fatalf("session %+v", res)
	}
	want := []string{mixedEmail, strings.ToLower(mixedEmail), strings.ToUpper(mixedEmail), mixedLocal, strings.ToLower(mixedLocal), strings.ToUpper(mixedLocal)}
	check := func(what string, job []byte) {
		t.Helper()
		var decoded struct{ PrivacyMask []string }
		if err := json.Unmarshal(job, &decoded); err != nil {
			t.Fatal(err)
		}
		for _, w := range want {
			if !slices.Contains(decoded.PrivacyMask, w) {
				t.Fatalf("%s: privacyMask %q misses %q", what, decoded.PrivacyMask, w)
			}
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
	explore.StepID = "2f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b"
	explore.Request.Role = ptr("admin")
	if err := h.handle("claim-1", protocol.MessageTypeBrowserExplore, explore); err != nil {
		t.Fatal(err)
	}
	h.conn.next(t, isResult("2f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b"))
	exploreRunner.mu.Lock()
	defer exploreRunner.mu.Unlock()
	check("exploration", exploreRunner.job)
}
