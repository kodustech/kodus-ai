package agent

import (
	"go/ast"
	"go/parser"
	"go/token"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

// generatedConsumers is every Consumer the generated types declare, read from types_gen.go itself so a consumer added in
// TypeScript is in the list without anyone editing this test.
func generatedConsumers(t *testing.T) []protocol.Consumer {
	t.Helper()
	f, err := parser.ParseFile(token.NewFileSet(), "../protocol/types_gen.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	var out []protocol.Consumer
	for _, d := range f.Decls {
		gd, ok := d.(*ast.GenDecl)
		if !ok || gd.Tok != token.CONST {
			continue
		}
		for _, sp := range gd.Specs {
			vs := sp.(*ast.ValueSpec)
			id, isIdent := vs.Type.(*ast.Ident)
			if !isIdent || id.Name != "Consumer" || len(vs.Values) != 1 {
				continue
			}
			lit, isLit := vs.Values[0].(*ast.BasicLit)
			if !isLit {
				continue
			}
			out = append(out, protocol.Consumer(strings.Trim(lit.Value, `"`)))
		}
	}
	if len(out) < 7 {
		t.Fatalf("collected %d consumers from types_gen.go, expected at least 7", len(out))
	}
	return out
}

func ceilingNack(err error) bool {
	code := nackCode(err)
	return code == "ceiling_exceeded" || code == "ceiling_passed"
}

// The cell enforces exactly HARD_EXPIRY_MINUTES per consumer (the generated table): the claim at the ceiling is taken, two
// minutes past it is nacked, a deadline already passed is nacked, and a consumer with no table entry fails here.
func TestEveryConsumerCeilingIsTheGeneratedOne(t *testing.T) {
	for _, c := range generatedConsumers(t) {
		t.Run(string(c), func(t *testing.T) {
			minutes, ok := protocol.ClaimHardCeilingMinutes[c]
			if !ok {
				t.Fatalf("consumer %s has no entry in protocol.ClaimHardCeilingMinutes", c)
			}
			ceiling, known := hardCeiling(c)
			if !known || ceiling != time.Duration(minutes)*time.Minute {
				t.Fatalf("hardCeiling(%s) = %v known=%v, generated %d min", c, ceiling, known, minutes)
			}
			h := newHarness(t)
			if c == protocol.ConsumerSandbox {
				h, _ = newSandboxHarness(t, 0)
			}
			// A sandbox claim comes in its own frame; every other consumer in claim.acquire. Both reach the same ceiling.
			acquire := func(id string, in time.Duration) error {
				at := protocol.FormatTime(h.clk.Now().Add(in))
				if c == protocol.ConsumerSandbox {
					return h.handle(id, protocol.MessageTypeSandboxAcquire, &protocol.SandboxAcquireBody{OrgID: "org-a", HardExpiresAt: at, EgressAllow: []string{"github.com"}})
				}
				b := h.acquireBody()
				b.Consumer = c
				b.HardExpiresAt = at
				return h.handle(id, protocol.MessageTypeClaimAcquire, b)
			}
			if err := acquire("claim-at", ceiling); err != nil {
				t.Fatalf("a claim at exactly the ceiling: %v", err)
			}
			if code := nackCode(acquire("claim-over", ceiling+2*time.Minute)); code != "ceiling_exceeded" {
				t.Fatalf("a claim 2 min past the ceiling: %q", code)
			}
			if code := nackCode(acquire("claim-past", -time.Minute)); code != "ceiling_passed" {
				t.Fatalf("a claim whose deadline passed: %q", code)
			}
		})
	}
}

// A consumer this cell does not know (newer than it) gets the generated fallback, and the cell says so once.
func TestAnUnknownConsumerTakesTheFallbackCeilingAndLogsItOnce(t *testing.T) {
	const unknown = protocol.Consumer("from_the_future")
	ceiling, known := hardCeiling(unknown)
	if known || ceiling != protocol.ClaimHardCeilingFallbackMinutes*time.Minute {
		t.Fatalf("hardCeiling of an unknown consumer: %v known=%v", ceiling, known)
	}
	h := newHarness(t)
	b := h.acquireBody()
	b.Consumer = unknown
	b.HardExpiresAt = protocol.FormatTime(h.clk.Now().Add(46 * time.Minute))
	for i, id := range []string{"claim-u1", "claim-u2", "claim-u3"} {
		err := h.handle(id, protocol.MessageTypeClaimAcquire, b)
		if i == 0 && ceilingNack(err) {
			t.Fatalf("an unknown consumer inside the slack: %v", err)
		}
	}
	b.HardExpiresAt = protocol.FormatTime(h.clk.Now().Add(50 * time.Minute))
	if code := nackCode(h.handle("claim-u4", protocol.MessageTypeClaimAcquire, b)); code != "ceiling_exceeded" {
		t.Fatalf("an unknown consumer past the fallback: %q", code)
	}
	if n := strings.Count(h.logs.String(), "claim.ceiling_fallback"); n != 1 {
		t.Fatalf("the fallback was logged %d times, want once:\n%s", n, h.logs.String())
	}
}

// Every feature that gates a ceiling is one this cell names, or the hub would hold the long ceiling back for ever.
func TestEveryCeilingGateFeatureIsNamedByTheCell(t *testing.T) {
	if len(protocol.ClaimCeilingFeatureGates) == 0 {
		t.Fatal("no gated ceiling")
	}
	for c, f := range protocol.ClaimCeilingFeatureGates {
		if !slices.Contains(protocol.Features(), f) {
			t.Errorf("consumer %s is gated on %q, which protocol.Features() does not name", c, f)
		}
		if _, ok := protocol.ClaimHardCeilingMinutes[c]; !ok {
			t.Errorf("consumer %s is gated but has no ceiling", c)
		}
	}
}
