package agent

import (
	"context"
	"encoding/json"
	"errors"
	"slices"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/agent/claims"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/browser"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

func (a *Agent) browserExploreFrame(trace context.Context, claimID string, b *protocol.BrowserExploreBody) error {
	if a.cfg.BrowserExplore == nil || !a.hubAccepts(protocol.FeatureBrowserExplore) {
		return nack("browser_explore_unavailable", "browser exploration was not negotiated")
	}
	if err := browser.CheckExploreRequest(b.Request); err != nil {
		return nack("invalid_body", "browser exploration request refused")
	}
	c, ok := a.claims.Get(claimID)
	if !ok || c.State() == claims.Released {
		return nack("unknown_claim", "claim unavailable")
	}
	if c.Acquire.Consumer != protocol.ConsumerRuntime || c.Acquire.Side != protocol.SideBase {
		return nack("exploration_scope", "browser exploration requires the base runtime claim")
	}
	canon, _ := json.Marshal(b.Request)
	return a.admitStep(stepAdmission{trace: trace, kind: protocol.MessageTypeBrowserExplore, claimID: claimID, stepID: b.StepID, canon: append([]byte("browser.explore\x00"), canon...)}, func(ctx context.Context, c *claims.Claim) { a.runBrowserExplore(ctx, c, b) })
}

func (a *Agent) runBrowserExplore(ctx context.Context, c *claims.Claim, b *protocol.BrowserExploreBody) {
	started := a.clock.Now()
	diagnostic := browserExploreDiagnostic{reason: browserExploreNoTarget}
	m := c.Machines()
	redactions := int64(0)
	result := protocol.BrowserExploreResult{Status: protocol.BrowserExploreStatusUnavailable, Candidates: []protocol.BrowserExploreCandidate{}}
	target, ok := browserTarget(c, b.Request.Target)
	var state json.RawMessage
	refused := false
	for _, s := range b.Request.Steps {
		// A placeholder is swapped only in a learn-login script (session.open): an exploration never types a credential.
		if (s.Goto != nil && protocol.HasPlaceholderText(*s.Goto)) || (s.Click != nil && protocol.HasPlaceholderText(*s.Click)) || (s.Press != nil && protocol.HasPlaceholderText(*s.Press)) || (s.WaitFor != nil && protocol.HasPlaceholderText(*s.WaitFor)) || slices.ContainsFunc(s.Fill, protocol.HasPlaceholderText) || slices.ContainsFunc(s.Select, protocol.HasPlaceholderText) {
			refused = true
		}
	}
	if role := b.Request.Role; role != nil {
		sess, open := c.SessionOf(*role)
		// As a role's probe: a session the browser cannot restore (an app that keeps its token in sessionStorage) would
		// explore signed out and show the planner the login page as the role's view.
		if _, bound := loginBindingOf(c, *role); !bound || !open || !ok || sess.Service != target.Service || !browserStateCarriesSession(sess.StorageState, sess.Authorization) {
			refused = true
		} else {
			state = sess.StorageState
		}
	}
	if refused {
		result.Status = protocol.BrowserExploreStatusBlocked
		diagnostic.reason = browserExploreRefused
	} else if ok {
		diagnostic.reason = ""
		value, err := (browser.Explorer{Runner: a.cfg.BrowserExplore, Services: a.cfg.BrowserServices, Redactor: redactorOf(c), Redactions: &redactions, StorageState: state, PrivacyMask: c.PrivacyMask()}).Run(ctx, browserSpec(c, m.Workload.MachineID, target), b.Request)
		if a.stepCancelled(ctx, c, "browser.explore", b.StepID, ctx.Err()) {
			return
		}
		switch {
		case err == nil:
			result = value
		case errors.Is(err, context.DeadlineExceeded):
			result.Status = protocol.BrowserExploreStatusTimeout
			diagnostic.reason = browserExploreDeadline
		case errors.Is(err, browser.ErrJobRefused):
			result.Status = protocol.BrowserExploreStatusBlocked
			diagnostic.reason = browserExploreRefused
		default:
			diagnostic.reason = browserExploreRunnerError
		}
	}
	diagnostic.durationMs = max(0, a.clock.Now().Sub(started).Milliseconds())
	a.sendStepResult(ctx, c, "browser.explore", &protocol.StepResultBody{StepID: b.StepID, Executor: protocol.ExecutorObserver, ImageID: m.Workload.ImageID, VMHealth: protocol.VMHealthOk, BrowserExploration: &result, Redactions: &redactions}, diagnostic)
}
