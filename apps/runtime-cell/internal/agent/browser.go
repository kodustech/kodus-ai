package agent

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"strings"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/agent/claims"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/browser"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/observer"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

// Browser probes (ADR-071): played in the cell's browser runner, a
// container of its own on the claim network, never in the VM and never by
// the observer machine (it cannot start containers). Like the observer's,
// the result is the cell's word on the step, executor and image, and the
// verdict reads it; the artifacts (screenshots, video, trace, HAR, pixel
// diffs) go to the evidence store with the round's grants.

// playsBrowser: a browser probe this cell plays itself. It needs a runner
// and the browser capture, which the hub sends only to a cell that names
// the feature and the cell reads only from a hub that accepts it. Anything
// else goes to the observer, which refuses it (browser_unavailable).
func (a *Agent) playsBrowser(b *protocol.ProbeRunBody) bool {
	return b.Probe.Spec.Browser != nil && a.cfg.Browser != nil && a.evidence.Asked(b.Evidence, protocol.EvidenceCaptureBrowser, protocol.FeatureBrowser)
}

// browserTarget is the exposed http service the page loads. A probe or an
// exploration that names a target gets that expose, only when it is an http
// one with the same service and port; one that names none gets the first http
// expose of the claim.
func browserTarget(c *claims.Claim, want *protocol.ProbeTarget) (protocol.Expose, bool) {
	for _, e := range c.Acquire.Expose {
		if e.Kind != protocol.ExposeKindHTTP {
			continue
		}
		if want == nil || (e.Service == want.Service && int64(e.Port) == want.Port) {
			return e, true
		}
	}
	return protocol.Expose{}, false
}

// browserSpec is the runner container's spec for a page on target: the claim, its workload, the target service and
// port, and the claim's http exposes (what a page's loopback port can mean beyond the target).
func browserSpec(c *claims.Claim, workload string, target protocol.Expose) browser.RunSpec {
	spec := browser.RunSpec{ClaimID: c.ID, Workload: workload, Service: target.Service, Port: int(target.Port)}
	for _, e := range c.Acquire.Expose {
		if e.Kind == protocol.ExposeKindHTTP {
			spec.Exposed = append(spec.Exposed, browser.ServicePort{Service: e.Service, Port: int(e.Port)})
		}
	}
	return spec
}

// browserRefusalOf is the closed category a round that could not play carries to the hub: the network rule the page broke,
// the cell's refusal of the steps, the session limit, or why the runner did not give a result. Never the error's text.
func browserRefusalOf(err error) protocol.StepResultBodyBrowserRefusal {
	var network *browser.NetworkRefusedError
	var runner *browser.RunnerError
	var refused *observer.ProbeRefusedError
	switch {
	case errors.As(err, &network):
		return network.Category
	case errors.Is(err, context.DeadlineExceeded):
		return protocol.StepResultBodyBrowserRefusalDeadline
	case errors.As(err, &runner):
		switch runner.Kind {
		case browser.RunnerCrashed:
			return protocol.StepResultBodyBrowserRefusalRunnerCrashed
		case browser.RunnerDeadline:
			return protocol.StepResultBodyBrowserRefusalDeadline
		case browser.RunnerUnavailable:
			return protocol.StepResultBodyBrowserRefusalRunnerUnavailable
		}
		// A kind this cell does not know (a newer runner) did not give a result either: unavailable, never its text.
		return protocol.StepResultBodyBrowserRefusalRunnerUnavailable
	case errors.As(err, &refused), errors.Is(err, browser.ErrJobRefused):
		return protocol.StepResultBodyBrowserRefusalProbeRefused
	}
	return protocol.StepResultBodyBrowserRefusalRunnerUnavailable
}

// refuseBrowser names why the round could not play, to a hub that accepts the field (feature browserRefusal); an older
// hub gets the bare result it always got.
func (a *Agent) refuseBrowser(res *protocol.StepResultBody, category protocol.StepResultBodyBrowserRefusal) {
	if a.hubAccepts(protocol.FeatureBrowserRefusal) {
		res.BrowserRefusal = &category
	}
}

func (a *Agent) runBrowser(ctx context.Context, c *claims.Claim, b *protocol.ProbeRunBody) {
	m := c.Machines()
	res := &protocol.StepResultBody{StepID: b.StepID, Executor: protocol.ExecutorObserver, ImageID: m.Workload.ImageID, VMHealth: protocol.VMHealthOk}
	target, ok := browserTarget(c, b.Probe.Spec.Browser.Target)
	if !ok {
		// Refused like an observer refusal: no probe field, inconclusive.
		c.Log.Info("probe.refused", "step", b.StepID, "reason", "target_not_exposed: the claim exposes no such http service")
		a.refuseBrowser(res, protocol.StepResultBodyBrowserRefusalTargetNotExposed)
		a.sendStepResult(ctx, c, "probe.run", res)
		return
	}
	// A probe of a role runs from that role's open session, opened on this same target, and never otherwise.
	var state json.RawMessage
	if role := b.Probe.Spec.Browser.Role; role != nil {
		s, open := c.SessionOf(*role)
		if _, bound := loginBindingOf(c, *role); !bound || !open || s.Service != target.Service {
			c.Log.Info("probe.refused", "step", b.StepID, "reason", "role_unavailable: no open login session for the role on this service")
			a.refuseBrowser(res, protocol.StepResultBodyBrowserRefusalProbeRefused)
			a.sendStepResult(ctx, c, "probe.run", res)
			return
		}
		// A session whose Authorization header the browser cannot restore (an app that keeps its token in sessionStorage)
		// would play signed out on both sides and compare the login page with itself.
		if !browserStateCarriesSession(s.StorageState, s.Authorization) {
			c.Log.Info("probe.refused", "step", b.StepID, "reason", "role_unavailable: the role's session holds no browser state")
			a.refuseBrowser(res, protocol.StepResultBodyBrowserRefusalProbeRefused)
			a.sendStepResult(ctx, c, "probe.run", res)
			return
		}
		state = s.StorageState
	}
	// The round, its back-end lanes and its artifacts all end inside the hub's wait.
	evidenceDeadline := a.evidenceDeadline(b)
	capture := browser.Capture{Runner: a.cfg.Browser, Services: a.cfg.BrowserServices, Redactor: redactorOf(c), Baseline: a.cfg.EvidenceHTTP}
	if b.Probe.Spec.Browser.Role != nil || b.Probe.Spec.Browser.Login != nil {
		capture.Rotated = a.rotatedRedactor(c)
	}
	t0 := a.clock.Now()
	out, err := capture.Run(ctx, browser.Request{
		Evidence:     b.Probe.Evidence,
		Probe:        *b.Probe.Spec.Browser,
		Spec:         browserSpec(c, m.Workload.MachineID, target),
		Baseline:     b.Evidence.Baseline,
		T0:           t0,
		StorageState: state,
		PrivacyMask:  c.PrivacyMask(),
	})
	t1 := a.clock.Now()
	if a.stepCancelled(ctx, c, "probe.run", b.StepID, err) {
		return
	}
	if err != nil {
		var refused *observer.ProbeRefusedError
		var network *browser.NetworkRefusedError
		switch {
		case errors.As(err, &network):
			// The page broke the network policy: only the category is logged and sent, never what it asked for.
			c.Log.Info("probe.refused", "step", b.StepID, "reason", "network_policy", "category", string(network.Category))
		case errors.As(err, &refused):
			c.Log.Info("probe.refused", "step", b.StepID, "reason", refused.Error())
		default:
			// The runner itself failed (it did not start, it crashed): the
			// round is inconclusive, never a finding about the app.
			c.Log.Warn("browser.unavailable", "step", b.StepID, "err", err)
		}
		a.refuseBrowser(res, browserRefusalOf(err))
		a.sendStepResult(ctx, c, "probe.run", res)
		return
	}
	if out.RunnerFailed {
		c.Log.Warn("browser.runner.partial", "step", b.StepID, "browser", out.BrowserVersion)
	} else if out.BrowserVersion != "" {
		c.Log.Info("browser.version", "step", b.StepID, "browser", out.BrowserVersion)
	}
	// One line per round: the app's subresources the runner aborted without ending the round (a long-poll listener that
	// timed out, an asset whose upstream failed), as closed counts. total=0 when there were none.
	c.Log.Info("browser.subresources", append([]any{"step", b.StepID}, out.Subresources.LogAttrs()...)...)
	for _, d := range out.Dropped {
		c.Log.Info("browser.artifact.dropped", "step", b.StepID, "why", d)
	}
	if out.Browser != nil && !a.hubAccepts(protocol.FeatureBrowserStepPage) {
		withoutStepPages(out.Browser.Steps)
	}
	p := &protocol.ProbeResult{
		StepID: b.StepID, Executor: "observer", ImageID: m.Workload.ImageID, Transport: protocol.ProbeResultTransportOk,
		Browser: out.Browser, Requests: out.Requests, DurationMs: max(t1.Sub(t0).Milliseconds(), 0),
	}
	// The back-end lanes of the same window (service logs, outbound calls).
	// An upload past the deadline is dropped: the result goes without its ref.
	ectx, cancel := context.WithDeadline(ctx, evidenceDeadline)
	a.evidence.AttachProbe(ectx, evidenceOf(c), b, p, t0, t1)
	var refs []protocol.EvidenceRef
	for _, art := range out.Artifacts {
		if ref := a.evidence.Upload(ectx, evidenceOf(c), b.Evidence, art.Type, art.ContentType, art.Body, art.Truncated, art.Redactions); ref != nil {
			refs = append(refs, *ref)
		}
	}
	cancel()
	if len(refs) > 0 {
		if p.Evidence == nil {
			p.Evidence = &protocol.ProbeEvidence{T0: protocol.FormatTime(t0), WindowMs: max(t1.Sub(t0).Milliseconds(), 0)}
		}
		p.Evidence.Refs = append(p.Evidence.Refs, refs...)
	}
	res.Probe = p
	a.sendStepResult(ctx, c, "probe.run", res)
}

// withoutStepPages is what a hub before browserStepPage reads: no page, and a covered click as the "not found" it was.
func withoutStepPages(steps []protocol.BrowserStepOutcome) {
	for i := range steps {
		steps[i].Page = nil
		if e := steps[i].Error; e != nil && *e == protocol.BrowserStepErrorCovered {
			older := protocol.BrowserStepErrorNotFound
			steps[i].Error = &older
		}
	}
}

// sessionCookieName is a cookie name that says it holds a session (sessionid, PHPSESSID, connect.sid, _app_session,
// remember_token); csrfCookieName is a CSRF token's, which signs no one in.
var (
	sessionCookieName = regexp.MustCompile(`(?i)sess|sid|auth|token|jwt|remember|login`)
	csrfCookieName    = regexp.MustCompile(`(?i)csrf|xsrf`)
)

// browserStateCarriesSession says whether a browser context restored from the storage state is signed in as the
// session is. A cookie session (no Authorization) is any cookie, localStorage item or IndexedDB database, as before.
// When the frontend sent an Authorization header, the state must hold what it is sent from: the token itself, a
// stored token (a refresh token the app trades on load), or a session cookie (httpOnly, or named as one, never a CSRF
// cookie). A language preference, a CSRF cookie or an offline cache alone is not a session.
func browserStateCarriesSession(raw []byte, authorization string) bool {
	var state struct {
		Cookies []struct {
			Name     string `json:"name"`
			HTTPOnly bool   `json:"httpOnly"`
		} `json:"cookies"`
		Origins []struct {
			LocalStorage []json.RawMessage `json:"localStorage"`
			IndexedDB    []json.RawMessage `json:"indexedDB"`
		} `json:"origins"`
	}
	if len(raw) == 0 || json.Unmarshal(raw, &state) != nil {
		return false
	}
	if authorization == "" {
		if len(state.Cookies) > 0 {
			return true
		}
		for _, o := range state.Origins {
			if len(o.LocalStorage) > 0 || len(o.IndexedDB) > 0 {
				return true
			}
		}
		return false
	}
	token := strings.TrimSpace(authorization)
	if _, after, found := strings.Cut(token, " "); found {
		token = strings.TrimSpace(after)
	}
	if len(token) >= browser.MinSessionValue && strings.Contains(string(raw), token) {
		return true
	}
	for _, ck := range state.Cookies {
		if csrfCookieName.MatchString(ck.Name) {
			continue
		}
		if ck.HTTPOnly || sessionCookieName.MatchString(ck.Name) {
			return true
		}
	}
	for _, v := range browser.StoredTokens(raw) {
		if len(v) >= browser.MinSessionValue {
			return true
		}
	}
	return false
}
