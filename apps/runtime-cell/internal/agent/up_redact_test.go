package agent

import (
	"strings"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
)

// An Up's Redact masks what the claim knows when it is called, the values read after the request was built included.
func TestAnUpRequestMasksTheValuesTheClaimLearnsDuringTheBoot(t *testing.T) {
	const value = "synthetic-app-value-Zq81Lm"
	h := newHarness(t)
	h.ready("claim-1")
	c, _ := h.a.claims.Get("claim-1")
	req := h.a.upRequest(c, driver.MachineRef{}, nil, "", nil, nil)
	if req.Redact == nil {
		t.Fatal("the request carries no redaction")
	}
	c.RememberBinding("pin-v1", value)
	if got := req.Redact("boot said " + value); strings.Contains(got, value) || !strings.HasPrefix(got, "boot said ") {
		t.Fatalf("got %q", got)
	}
}
