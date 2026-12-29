package agent

import (
	"archive/tar"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/browser"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/kodyexec"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

const step2 = "2f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b"

// mixedCaseReader answers the login binding's email ref with mixedEmail and every other ref with the password.
func mixedCaseReader(_ context.Context, _, _, key, _ string) (string, error) {
	if key == "email-pin-v1" {
		return mixedEmail, nil
	}
	return loginPassword, nil
}

func withLoginBinding(b *protocol.ClaimAcquireBody) {
	b.BindingToken = ptr("claim-token-0001")
	b.EnvironmentBindings = []protocol.ClaimAcquireBodyEnvironmentBindingsItem{loginBinding()}
}

// snapshotRunner is an exploration whose page shows text.
type snapshotRunner struct {
	mu       sync.Mutex
	snapshot string
	job      []byte
}

func (r *snapshotRunner) Run(_ context.Context, _ browser.RunSpec, job []byte, out io.Writer) error {
	r.mu.Lock()
	r.job = append([]byte(nil), job...)
	r.mu.Unlock()
	result, _ := json.Marshal(protocol.BrowserExploreResult{Status: protocol.BrowserExploreStatusObserved, Snapshot: r.snapshot, Candidates: []protocol.BrowserExploreCandidate{}, ActionsCompleted: 1, DurationMs: 2, CliCalls: 2})
	tw := tar.NewWriter(out)
	if err := tw.WriteHeader(&tar.Header{Name: "exploration.json", Mode: 0o644, Size: int64(len(result)), Typeflag: tar.TypeReg}); err != nil {
		return err
	}
	if _, err := tw.Write(result); err != nil {
		return err
	}
	return tw.Close()
}

// A planner or learner step comes before the first session.open of a role (an exploration, a command): the account's
// email is already masked in its answer and in the runner's privacy mask, never waiting for the session.
func TestLoginIdentityIsMaskedInStepsThatRunBeforeAnySessionOpens(t *testing.T) {
	page := "Welcome " + mixedEmail + " (" + strings.ToLower(mixedEmail) + "), Hello " + strings.ToUpper(mixedLocal) + " on /admin/users"
	explore := &snapshotRunner{snapshot: page}
	h := newHarness(t, func(c *Config) {
		c.BrowserExplore = explore
		c.BindingReader = mixedCaseReader
		c.Transport = stubTransport{exec: func(context.Context, kodyexec.Request) (kodyexec.Result, error) {
			return kodyexec.Result{Stdout: page, Stderr: "user " + strings.ToUpper(mixedEmail)}, nil
		}}
	})
	h.a.accepts = protocol.Accepted(&protocol.AckBody{Accepts: []string{protocol.FeatureBrowserExplore, protocol.FeatureLoginSessions}})
	h.ready("claim-1", withApp, withLoginBinding)
	if c, _ := h.a.claims.Get("claim-1"); len(c.KnownOf(claimsLogin)) != 0 {
		t.Fatal("the identity was known before any step: the test proves nothing")
	}

	body := explorationBody()
	if err := h.handle("claim-1", protocol.MessageTypeBrowserExplore, body); err != nil {
		t.Fatal(err)
	}
	res := h.conn.next(t, isResult(step1)).(*protocol.StepResultBody)
	if res.BrowserExploration == nil {
		t.Fatalf("exploration: %+v", res)
	}
	assertMasked(t, "exploration snapshot", res.BrowserExploration.Snapshot)
	if !strings.Contains(res.BrowserExploration.Snapshot, "/admin/users") {
		t.Fatalf("a URL path was masked: %q", res.BrowserExploration.Snapshot)
	}
	explore.mu.Lock()
	var job struct{ PrivacyMask []string }
	if err := json.Unmarshal(explore.job, &job); err != nil {
		t.Fatal(err)
	}
	explore.mu.Unlock()
	if !slices.Contains(job.PrivacyMask, mixedEmail) || !slices.Contains(job.PrivacyMask, mixedLocal) {
		t.Fatalf("the first exploration's privacyMask %q lacks the account", job.PrivacyMask)
	}

	if err := h.handle("claim-1", protocol.MessageTypeExec, &protocol.ExecBody{StepID: step2, Command: "echo", TimeoutMs: 1000}); err != nil {
		t.Fatal(err)
	}
	ex := h.conn.next(t, isResult(step2)).(*protocol.StepResultBody)
	if ex.Exec == nil {
		t.Fatalf("exec: %+v", ex)
	}
	assertMasked(t, "exec stdout", ex.Exec.Stdout)
	assertMasked(t, "exec stderr", ex.Exec.Stderr)
}

const claimsLogin = "login"

func assertMasked(t *testing.T, what, text string) {
	t.Helper()
	if lower := strings.ToLower(text); strings.Contains(lower, "synthetic") || !strings.Contains(text, "[redacted:login]") {
		t.Fatalf("%s: the account shows: %q", what, text)
	}
}

// An email's local part is masked as a word of its own in any letter case, and never inside another word or a URL
// path, which are behavior and not a secret; the full email is masked everywhere, in any case.
func TestLoginLocalPartIsMaskedAsAWholeTokenOnly(t *testing.T) {
	for _, tc := range []struct {
		email        string
		kept, hidden []string
	}{
		{"admin@acme.test", []string{"GET /admin/users 200", "Administrator", "see /api/admin", "badmin", "admin_panel", "admins"}, []string{"Hello admin", "Hello ADMIN!", "ADMIN@ACME.TEST", "admin@acme.test", "Admin, welcome", "user=admin&x=1"}},
		{"test@acme.test", []string{"the latest build", "contest", "/test/run", "tests"}, []string{"Hello test", "TEST@ACME.TEST", "(test)"}},
		// Three characters is the shortest local part masked on its own.
		{"bob@acme.test", []string{"bobcat", "/bob/x", "Bobby"}, []string{"Hello bob", "BOB@ACME.TEST", "bob@acme.test"}},
	} {
		a, c := loginClaim(t, protocol.ConsumerRuntime, true)
		a.cfg.BindingReader = func(_ context.Context, _, _, key, _ string) (string, error) {
			if key == "email-ref-v1" {
				return tc.email, nil
			}
			return loginPassword, nil
		}
		a.cfg.BrowserExplore = &fakeRunner{session: okSession}
		if res := a.openSession(context.Background(), c, request("admin")); res.Status != protocol.SessionOpenStatusOpen {
			t.Fatalf("session %+v", res)
		}
		for _, text := range tc.kept {
			if out, n := c.Redactor().String(text); out != text || n != 0 {
				t.Errorf("%s: %q was changed to %q", tc.email, text, out)
			}
		}
		for _, text := range tc.hidden {
			// The full email goes first: its domain is gone with it, not left after a masked local part.
			if out, n := c.Redactor().String(text); n == 0 || !strings.Contains(out, "[redacted:login]") || strings.Contains(strings.ToLower(out), strings.ToLower(strings.Split(tc.email, "@")[0])) || (strings.Contains(text, "@") && strings.Contains(strings.ToLower(out), "acme")) {
				t.Errorf("%s: %q was not masked: %q", tc.email, text, out)
			}
		}
	}
}

func withProbeBinding(b *protocol.ClaimAcquireBody) {
	withLoginBinding(b)
	b.EnvironmentBindings = append([]protocol.ClaimAcquireBodyEnvironmentBindingsItem{{Consumer: "probe", Name: "svc", Ref: "p", Version: 1, Header: ptr("X-Key"), Service: ptr("api")}}, b.EnvironmentBindings...)
}

// A browser probe keeps its evidence on a claim with a login and a `probe` binding (its runner holds no binding and the
// redactor holds every binding value), and is refused on a claim with an `app` binding, which the page could show.
func TestBrowserProbeOnAMixedLoginClaimPlaysWithEvidenceAndAnAppBindingRefusesIt(t *testing.T) {
	run := func(edit func(*protocol.ClaimAcquireBody)) (*rotatingRunner, *evidenceStore, error) {
		store := newEvidenceStore(t)
		runner := &rotatingRunner{}
		h := newHarness(t, func(c *Config) {
			c.Browser = runner
			c.BrowserExplore = &fakeRunner{session: okSession}
			c.BindingReader = mixedCaseReader
		})
		h.drv.AppBindingEnv = true
		runner.t0 = h.clk.Now()
		h.a.accepts = protocol.Accepted(&protocol.AckBody{Accepts: []string{protocol.FeatureBrowser, protocol.FeatureTimedRequests, protocol.FeatureLoginSessions}})
		h.ready("claim-1", withApp, edit)
		c, _ := h.a.claims.Get("claim-1")
		if res := h.a.openSession(context.Background(), c, request("admin")); res.Status != protocol.SessionOpenStatusOpen {
			t.Fatalf("session %+v", res)
		}
		exp := h.clk.Now().Add(10 * 60 * 1e9)
		ev := &protocol.EvidenceRequest{Capture: []protocol.EvidenceCapture{protocol.EvidenceCaptureBrowser}, Uploads: []protocol.UploadGrant{
			store.grant(protocol.EvidenceUploadTypeScreenshot0, protocol.EvidenceContentTypeImagePng, 2<<20, exp),
			store.grant(protocol.EvidenceUploadTypeHar, protocol.EvidenceContentTypeApplicationJSON, 10<<20, exp),
		}}
		body := browserProbeRun(ev)
		body.Probe.Spec.Browser.Role = ptr("admin")
		err := h.handle("claim-1", protocol.MessageTypeProbeRun, body)
		if err == nil {
			h.conn.next(t, isResult(step1))
		}
		return runner, store, err
	}
	runner, store, err := run(withProbeBinding)
	if err != nil || runner.job == nil {
		t.Fatalf("a login + probe claim did not play the browser probe: %v", err)
	}
	if _, ok := store.get("/har"); !ok {
		t.Fatal("the evidence of a login + probe claim was dropped")
	}
	runner, _, err = run(func(b *protocol.ClaimAcquireBody) {
		withLoginBinding(b)
		b.EnvironmentBindings = append(b.EnvironmentBindings, protocol.ClaimAcquireBodyEnvironmentBindingsItem{Consumer: "app", Name: "API_KEY", Ref: "a", Version: 1, Header: ptr("X-Key"), Service: ptr("app")})
	})
	if code := nackCode(err); code != "credential_scope" || runner.job != nil {
		t.Fatalf("an app binding: code %q, ran %v", code, runner.job != nil)
	}
}

// Eight accounts with an email in mixed case reach the runner as one entry per value the runner needs (the email as
// saved, its local part), inside the runner's cap, in the job the cell builds.
func TestPrivacyMaskOfEightMixedCaseAccountsFitsTheRunnersCap(t *testing.T) {
	const accounts = 8
	explore := &snapshotRunner{snapshot: "x"}
	emails := map[string]string{}
	h := newHarness(t, func(c *Config) {
		c.BrowserExplore = explore
		c.BindingReader = func(_ context.Context, _, _, key, _ string) (string, error) {
			if v, ok := emails[key]; ok {
				return v, nil
			}
			return loginPassword, nil
		}
	})
	h.a.accepts = protocol.Accepted(&protocol.AckBody{Accepts: []string{protocol.FeatureBrowserExplore, protocol.FeatureLoginSessions}})
	var want []string
	h.ready("claim-1", withApp, func(b *protocol.ClaimAcquireBody) {
		b.BindingToken = ptr("claim-token-0001")
		for i := range accounts {
			role, ref := fmt.Sprintf("role%d", i), fmt.Sprintf("email-%d", i)
			local := fmt.Sprintf("User.Number%d", i)
			emails[ref+"-v1"] = local + "@Example.Test"
			want = append(want, local, local+"@Example.Test")
			b.EnvironmentBindings = append(b.EnvironmentBindings, protocol.ClaimAcquireBodyEnvironmentBindingsItem{Consumer: protocol.ClaimAcquireBodyEnvironmentBindingsItemConsumerLogin, Name: role, Ref: fmt.Sprintf("pin-%d", i), Version: 1, EmailRef: ptr(ref)})
		}
	})
	body := explorationBody()
	if err := h.handle("claim-1", protocol.MessageTypeBrowserExplore, body); err != nil {
		t.Fatal(err)
	}
	h.conn.next(t, isResult(step1))
	explore.mu.Lock()
	defer explore.mu.Unlock()
	var job struct{ PrivacyMask []string }
	if err := json.Unmarshal(explore.job, &job); err != nil {
		t.Fatal(err)
	}
	if len(job.PrivacyMask) != 2*accounts || len(job.PrivacyMask) > 32 {
		t.Fatalf("%d entries for %d accounts: %q", len(job.PrivacyMask), accounts, job.PrivacyMask)
	}
	for _, w := range want {
		if !slices.Contains(job.PrivacyMask, w) {
			t.Fatalf("%q missing from %q", w, job.PrivacyMask)
		}
	}
}
