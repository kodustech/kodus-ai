package agent

import (
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/browser"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

// A browser probe that cannot play says why, as a closed category, to a hub that accepts it (feature browserRefusal):
// the report shows it instead of a bare "inconclusive". The category never carries the page's URL or error text.
func TestBrowserProbeThatCannotPlayCarriesItsCategoryToTheHub(t *testing.T) {
	const private = "PRIVATE_URL_http://tenant.example.invalid/pay?token=x"
	for _, tc := range []struct {
		name   string
		err    error
		noApp  bool
		accept bool
		want   protocol.StepResultBodyBrowserRefusal
	}{
		{name: "network denial", err: &browser.NetworkRefusedError{Category: protocol.StepResultBodyBrowserRefusalForeignHost}, accept: true, want: protocol.StepResultBodyBrowserRefusalForeignHost},
		{name: "network denial wrapped", err: fmt.Errorf("%s: %w", private, &browser.NetworkRefusedError{Category: protocol.StepResultBodyBrowserRefusalRedirect}), accept: true, want: protocol.StepResultBodyBrowserRefusalRedirect},
		{name: "steps refused", err: browser.ErrJobRefused, accept: true, want: protocol.StepResultBodyBrowserRefusalProbeRefused},
		{name: "runner crashed", err: &browser.RunnerError{Kind: browser.RunnerCrashed, Err: errors.New(private)}, accept: true, want: protocol.StepResultBodyBrowserRefusalRunnerCrashed},
		{name: "runner unavailable", err: &browser.RunnerError{Kind: browser.RunnerUnavailable, Err: errors.New(private)}, accept: true, want: protocol.StepResultBodyBrowserRefusalRunnerUnavailable},
		{name: "runner of an unknown kind", err: &browser.RunnerError{Kind: browser.RunnerKind("oom"), Err: errors.New(private)}, accept: true, want: protocol.StepResultBodyBrowserRefusalRunnerUnavailable},
		{name: "runner deadline", err: &browser.RunnerError{Kind: browser.RunnerDeadline, Err: errors.New(private)}, accept: true, want: protocol.StepResultBodyBrowserRefusalDeadline},
		{name: "session deadline", err: fmt.Errorf("%s: %w", private, context.DeadlineExceeded), accept: true, want: protocol.StepResultBodyBrowserRefusalDeadline},
		{name: "any other error", err: errors.New(private), accept: true, want: protocol.StepResultBodyBrowserRefusalRunnerUnavailable},
		{name: "target not exposed", noApp: true, accept: true, want: protocol.StepResultBodyBrowserRefusalTargetNotExposed},
		{name: "hub that does not accept it", err: &browser.NetworkRefusedError{Category: protocol.StepResultBodyBrowserRefusalForeignHost}, accept: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness(t, func(c *Config) {
				c.Browser = telemetryFailureRunner(func(context.Context, browser.RunSpec, []byte, io.Writer) error { return tc.err })
			})
			accepts := []string{protocol.FeatureBrowser}
			if tc.accept {
				accepts = append(accepts, protocol.FeatureBrowserRefusal)
			}
			h.a.accepts = protocol.Accepted(&protocol.AckBody{Accepts: accepts})
			h.ready("claim-1", func(b *protocol.ClaimAcquireBody) {
				if !tc.noApp {
					withApp(b)
				}
			})
			body := browserProbeRun(&protocol.EvidenceRequest{Capture: []protocol.EvidenceCapture{protocol.EvidenceCaptureBrowser}})
			if err := h.handle("claim-1", protocol.MessageTypeProbeRun, body); err != nil {
				t.Fatal(err)
			}
			result := h.conn.next(t, isResult(step1)).(*protocol.StepResultBody)
			if result.Probe != nil {
				t.Fatalf("a refused round carries no probe: %+v", result.Probe)
			}
			if tc.want == "" {
				if result.BrowserRefusal != nil {
					t.Fatalf("sent to a hub that did not accept it: %v", *result.BrowserRefusal)
				}
				return
			}
			if result.BrowserRefusal == nil || *result.BrowserRefusal != tc.want {
				t.Fatalf("browserRefusal = %v, want %s", result.BrowserRefusal, tc.want)
			}
			if strings.Contains(fmt.Sprintf("%+v", result), "PRIVATE_URL") {
				t.Fatal("the page's URL reached the step result")
			}
		})
	}
}
