package agent

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"image"
	"image/png"
	"io"
	"strings"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/browser"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

// rotatingRunner is a recorded round whose app rotated the session: a new token in a response header and body, and a
// new cookie in the storage the context ended with, echoed by the page's console.
type rotatingRunner struct {
	t0  time.Time
	job []byte
}

const (
	rotatedHeader = "rotated-header-token-1111"
	rotatedBody   = "rotated-body-token-2222"
	rotatedCookie = "rotated-cookie-value-3333"
	// replacedCookie was set by a response and replaced before the context ended: only the runner's report names it.
	replacedCookie = "replaced-cookie-value-4444"
)

func (r *rotatingRunner) Run(_ context.Context, _ browser.RunSpec, job []byte, out io.Writer) error {
	r.job = job
	result, _ := json.Marshal(map[string]any{
		"t0Epoch": r.t0.UnixMilli(), "videoStartMs": 5,
		"steps":   []map[string]any{{"index": 0, "kind": "goto", "ok": true, "startMs": 10, "endMs": 20}, {"index": 1, "kind": "screenshot", "ok": true, "startMs": 20, "endMs": 30, "screenshot": 0}},
		"console": []map[string]any{{"level": "log", "text": "session is now " + rotatedCookie + " via " + rotatedHeader + " was " + replacedCookie, "at": 15}, {"level": "log", "text": "plain-console-line", "at": 16}},
		"network": []map[string]any{{"method": "GET", "url": "http://app.localhost:3000/orders?next=" + rotatedBody, "at": 12, "complete": true, "status": 200, "ms": 3}}, "networkComplete": true, "networkTruncated": false,
		"rotatedCookies": []string{replacedCookie},
		"sessionEnd":     map[string]any{"cookies": []map[string]any{{"name": "sid", "value": rotatedCookie, "domain": "app.localhost"}}, "origins": []any{}},
	})
	har, _ := json.Marshal(map[string]any{"log": map[string]any{"entries": []map[string]any{{
		"startedDateTime": r.t0.Add(12 * time.Millisecond).Format(time.RFC3339Nano), "time": 3,
		"request": map[string]any{"method": "GET", "url": "http://app.localhost:3000/orders?next=" + rotatedBody},
		"response": map[string]any{
			"status":  200,
			"headers": []map[string]string{{"name": "X-Auth-Token", "value": rotatedHeader}, {"name": "Content-Type", "value": "application/json"}},
			"content": map[string]any{"mimeType": "application/json", "text": `{"data":{"refresh_token":"` + rotatedBody + `","name":"plain-name-here"}}`},
		},
	}}}})
	tw := tar.NewWriter(out)
	for _, f := range []struct {
		name string
		body []byte
	}{{"result.json", result}, {"screenshot-0.png", onePixelPNG()}, {"har.json", har}} {
		_ = tw.WriteHeader(&tar.Header{Name: f.name, Mode: 0o644, Size: int64(len(f.body)), Typeflag: tar.TypeReg})
		_, _ = tw.Write(f.body)
	}
	return tw.Close()
}

func onePixelPNG() []byte {
	img := image.NewNRGBA(image.Rect(0, 0, 20, 10))
	for i := range img.Pix {
		img.Pix[i] = 255
	}
	var buf bytes.Buffer
	_ = png.Encode(&buf, img)
	return buf.Bytes()
}

// A browser round of a signed-in role whose app rotates the session: the new values are masked in the HAR, the
// console and the step result before they leave the cell, the same as for an HTTP probe.
func TestBrowserRoundOfASessionRoleMasksWhatTheAppRotated(t *testing.T) {
	masksWhatTheAppRotated(t, func(p *protocol.BrowserProbe) { p.Role = ptr("admin") })
}

// The recipe's test user signs in inside the round: the tokens its app gave (Firebase keeps them in IndexedDB) are masked too.
func TestBrowserRoundOfTheTestUserMasksWhatTheAppGave(t *testing.T) {
	masksWhatTheAppRotated(t, func(p *protocol.BrowserProbe) {
		p.Login = &protocol.BrowserProbeLogin{Path: "/login", EmailSelector: "#email", PasswordSelector: "#password", SubmitSelector: "#go", SignedInSelector: "nav", Email: "tester@example.test", Password: "synthetic-pass-0001"}
	})
}

func masksWhatTheAppRotated(t *testing.T, signIn func(*protocol.BrowserProbe)) {
	t.Helper()
	store := newEvidenceStore(t)
	runner := rotatingRunner{}
	h := newHarness(t, func(c *Config) {
		c.Browser = &runner
		c.BrowserExplore = &fakeRunner{session: okSession}
		c.BindingReader = func(_ context.Context, _, _, key, _ string) (string, error) {
			if key == "email-pin-v1" {
				return loginEmail, nil
			}
			return loginPassword, nil
		}
	})
	runner.t0 = h.clk.Now()
	h.a.accepts = protocol.Accepted(&protocol.AckBody{Accepts: []string{protocol.FeatureBrowser, protocol.FeatureTimedRequests}})
	h.ready("claim-1", withApp, func(b *protocol.ClaimAcquireBody) {
		b.BindingToken = ptr("claim-token-0001")
		b.EnvironmentBindings = []protocol.ClaimAcquireBodyEnvironmentBindingsItem{loginBinding()}
	})
	c, _ := h.a.claims.Get("claim-1")
	if res := h.a.openSession(context.Background(), c, request("admin")); res.Status != protocol.SessionOpenStatusOpen {
		t.Fatalf("session %+v", res)
	}
	exp := h.clk.Now().Add(10 * time.Minute)
	ev := &protocol.EvidenceRequest{Capture: []protocol.EvidenceCapture{protocol.EvidenceCaptureBrowser}, Uploads: []protocol.UploadGrant{
		store.grant(protocol.EvidenceUploadTypeScreenshot0, protocol.EvidenceContentTypeImagePng, 2<<20, exp),
		store.grant(protocol.EvidenceUploadTypeHar, protocol.EvidenceContentTypeApplicationJSON, 10<<20, exp),
	}}
	body := browserProbeRun(ev)
	signIn(body.Probe.Spec.Browser)
	if err := h.handle("claim-1", protocol.MessageTypeProbeRun, body); err != nil {
		t.Fatal(err)
	}
	r := h.conn.next(t, isResult(step1)).(*protocol.StepResultBody)
	if r.Probe == nil || r.Probe.Browser == nil {
		t.Fatalf("no browser result: %+v", r.Probe)
	}
	har, ok := store.get("/har")
	if !ok {
		t.Fatal("no HAR uploaded")
	}
	frame, _ := json.Marshal(r)
	for _, v := range []string{rotatedHeader, rotatedBody, rotatedCookie, replacedCookie} {
		if strings.Contains(har.body, v) || strings.Contains(string(frame), v) {
			t.Fatalf("%q left the cell (HAR %s, result %s)", v, har.body, frame)
		}
	}
	if !strings.Contains(string(frame), "plain-console-line") {
		t.Fatal("a plain console line was masked")
	}
}

// countingRunner fails every round it is given and counts them.
type countingRunner struct{ calls int }

func (r *countingRunner) Run(context.Context, browser.RunSpec, []byte, io.Writer) error {
	r.calls++
	return errors.New("not expected")
}

// A role whose session carries an Authorization header the browser cannot restore (the app keeps its token in
// sessionStorage) has its browser probe refused, never played signed out on both sides, even when the state holds
// something unrelated (a language preference, a CSRF cookie, a cache). The token in the state, a session cookie, or a
// cookie session with no header plays.
func TestABrowserProbeOfASessionTheBrowserCannotRestoreIsRefused(t *testing.T) {
	const token = "synthetic-token-9911"
	for _, tc := range []struct {
		name          string
		authorization string
		state         string
		plays         bool
	}{
		{"no browser state", bearerValue, `{"cookies":[],"origins":[]}`, false},
		{"a language preference only", bearerValue, `{"cookies":[],"origins":[{"origin":"http://app.localhost","localStorage":[{"name":"i18nextLng","value":"en-US"}]}]}`, false},
		{"a CSRF cookie only", bearerValue, `{"cookies":[{"name":"csrftoken","value":"synthetic-csrf-0001","domain":"app.localhost","path":"/","expires":-1,"httpOnly":false}],"origins":[]}`, false},
		{"an offline cache only", bearerValue, `{"cookies":[],"origins":[{"origin":"http://app.localhost","indexedDB":[{"name":"workbox-expiration","version":1,"stores":[{"name":"cache-entries","records":[{"key":1,"value":{"url":"/app.js","timestamp":1}}]}]}]}]}`, false},
		{"the token in localStorage", bearerValue, `{"cookies":[],"origins":[{"origin":"http://app.localhost","localStorage":[{"name":"i18nextLng","value":"en-US"},{"name":"auth","value":"{\"jwt\":\"` + token + `\"}"}]}]}`, true},
		{"a refresh token in localStorage", bearerValue, `{"cookies":[],"origins":[{"origin":"http://app.localhost","localStorage":[{"name":"refresh_token","value":"synthetic-refresh-0001"}]}]}`, true},
		{"an httpOnly session cookie", bearerValue, `{"cookies":[{"name":"app","value":"synthetic-cookie-0001","domain":"app.localhost","path":"/","expires":-1,"httpOnly":true}],"origins":[]}`, true},
		{"a cookie session with no header", "", `{"cookies":[{"name":"app","value":"synthetic-cookie-0001","domain":"app.localhost","path":"/","expires":-1,"httpOnly":false}],"origins":[]}`, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			runner := &countingRunner{}
			auth := ""
			if tc.authorization != "" {
				auth = `"authorization":"` + tc.authorization + `",`
			}
			h := newHarness(t, func(c *Config) {
				c.Browser = runner
				c.BrowserExplore = &fakeRunner{session: `{"ok":true,` + auth + `"storageState":` + tc.state + `}`}
				c.BindingReader = func(_ context.Context, _, _, key, _ string) (string, error) {
					if key == "email-pin-v1" {
						return loginEmail, nil
					}
					return loginPassword, nil
				}
			})
			h.a.accepts = protocol.Accepted(&protocol.AckBody{Accepts: []string{protocol.FeatureBrowser, protocol.FeatureBrowserRefusal}})
			h.ready("claim-1", withApp, withLoginBinding)
			c, _ := h.a.claims.Get("claim-1")
			if res := h.a.openSession(context.Background(), c, request("admin")); res.Status != protocol.SessionOpenStatusOpen {
				t.Fatalf("session %+v", res)
			}
			body := browserProbeRun(&protocol.EvidenceRequest{Capture: []protocol.EvidenceCapture{protocol.EvidenceCaptureBrowser}})
			body.Probe.Spec.Browser.Role = ptr("admin")
			if err := h.handle("claim-1", protocol.MessageTypeProbeRun, body); err != nil {
				t.Fatal(err)
			}
			r := h.conn.next(t, isResult(step1)).(*protocol.StepResultBody)
			refused := r.BrowserRefusal != nil && *r.BrowserRefusal == protocol.StepResultBodyBrowserRefusalProbeRefused && runner.calls == 0
			if tc.plays && (refused || runner.calls != 1) {
				t.Fatalf("refused a session the browser restores: refusal %v calls %d", r.BrowserRefusal, runner.calls)
			}
			if !tc.plays && (!refused || r.Probe != nil) {
				t.Fatalf("played: %+v refusal %v calls %d", r.Probe, r.BrowserRefusal, runner.calls)
			}
		})
	}
}
