package agent

import (
	"context"
	"encoding/json"
	"slices"
	"strings"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/agent/claims"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/agent/source"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/redact"
)

// claimSource admits a claim.source: a listing, a read or a search of the
// checkout the base claim booted from, answered by step.result source. Only
// the base side of a Run, as browser.explore; and never a claim whose app
// holds a secret, since a service may have written it into a bound checkout.
func (a *Agent) claimSource(tctx context.Context, claimID string, b *protocol.ClaimSourceBody) error {
	c, ok := a.claims.Get(claimID)
	if !ok || c.State() == claims.Released {
		return nack("unknown_claim", "%s", claimID)
	}
	if c.Acquire.Consumer != protocol.ConsumerRuntime || c.Acquire.Side != protocol.SideBase {
		return nack("exploration_scope", "the source is read on the base runtime claim")
	}
	if c.HasAppBindings() {
		return nack("credential_scope", "the source is not read beside application credentials")
	}
	canon, err := json.Marshal(b.Source)
	if err != nil {
		return nack("invalid_body", "source: %v", err)
	}
	return a.admitStep(stepAdmission{trace: tctx, kind: protocol.MessageTypeClaimSource, claimID: claimID, stepID: b.StepID, canon: append([]byte("claim.source\x00"), canon...)},
		func(ctx context.Context, c *claims.Claim) { a.runSource(ctx, c, b) })
}

func (a *Agent) runSource(ctx context.Context, c *claims.Claim, b *protocol.ClaimSourceBody) {
	start := a.clock.Now()
	workload := c.Machines().Workload
	res := &protocol.StepResultBody{StepID: b.StepID, Executor: protocol.ExecutorVM, ImageID: workload.ImageID, VMHealth: protocol.VMHealthOk}
	// No checkout, or one that cannot be read, is a result with no source: the worker reads the platform instead.
	if _, checkout := c.Compose(); checkout != "" {
		got, err := a.readSource(ctx, c, checkout, b.Source)
		if a.stepCancelled(ctx, c, "claim.source", b.StepID, ctx.Err()) {
			return
		}
		if err == nil {
			withoutSecretPaths(&got, redactorOf(c))
			res.Source = &got
		} else {
			// Never the error's text: it may name a path of the customer's.
			c.Log.Warn("claim.source.failed", "step", b.StepID, "op", b.Source.Op)
		}
	}
	d := a.clock.Now().Sub(start).Milliseconds()
	res.DurationMs = &d
	a.sendStepResult(ctx, c, "claim.source", res)
}

// withoutSecretPaths leaves out each path that holds a value the cell hides: the
// application names files in its checkout too. A path is never rewritten, it
// would name another file; the answer says it is not whole, so the worker lists
// from the platform.
func withoutSecretPaths(got *protocol.StepResultBodySource, r *redact.Redactor) {
	if r.HitsBesideTokens(strings.Join(got.Paths, "\n")) == 0 {
		return
	}
	kept := slices.DeleteFunc(got.Paths, func(p string) bool { return r.HitsBesideTokens(p) > 0 })
	if len(kept) < len(got.Paths) {
		partial := true
		got.Truncated = &partial
	}
	got.Paths = kept
}

func (a *Agent) readSource(ctx context.Context, c *claims.Claim, checkout string, r protocol.ClaimSourceBodySource) (protocol.StepResultBodySource, error) {
	switch r.Op {
	case protocol.ClaimSourceBodySourceOpFiles:
		return source.Files(checkout, r.Paths, *r.MaxBytes, redactorOf(c).SourceText)
	case protocol.ClaimSourceBodySourceOpGrep:
		return source.Grep(ctx, checkout, source.Under(r.Path), *r.Text, r.IgnoreCase != nil && *r.IgnoreCase, protocol.ClaimSourceGrepMs*time.Millisecond)
	case protocol.ClaimSourceBodySourceOpTree:
	}
	offset := 0
	if r.Offset != nil {
		offset = int(*r.Offset)
	}
	return source.Tree(ctx, checkout, offset)
}
