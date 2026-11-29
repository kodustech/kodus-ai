package agent

import (
	"slices"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

// A cold template seed of a heavy repository outlives 45 min (dev, 2026-11-28: 39.5 min of build before compose and
// seeds), so a setup claim lives HARD_EXPIRY_MINUTES.setup (75 min). The cell names longSetup so the hub sends it that
// ceiling, and the older 45 to a cell that does not.
func TestASetupClaimTakesItsLongCeilingAndNoMore(t *testing.T) {
	h := newHarness(t)
	b := h.acquireBody()
	b.Consumer, b.Side = protocol.ConsumerSetup, protocol.SideSetup
	b.HardExpiresAt = protocol.FormatTime(h.clk.Now().Add(75 * time.Minute))
	if err := h.handle("claim-l1", protocol.MessageTypeClaimAcquire, b); err != nil {
		t.Fatalf("a setup claim of 75 min: %v", err)
	}
	b.HardExpiresAt = protocol.FormatTime(h.clk.Now().Add(80 * time.Minute))
	if code := nackCode(h.handle("claim-l2", protocol.MessageTypeClaimAcquire, b)); code != "ceiling_exceeded" {
		t.Fatalf("a setup claim past 75 min: %q", code)
	}
	if !slices.Contains(protocol.Features(), protocol.FeatureLongSetup) {
		t.Fatal("the cell does not name longSetup, so the hub keeps its setups at 45 min")
	}
}
