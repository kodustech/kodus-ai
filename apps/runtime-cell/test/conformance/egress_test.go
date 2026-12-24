package conformance

import (
	"context"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/policy"
)

// storePusher is an egress that is only its policy store.
type storePusher struct{ s *policy.Store }

func (p storePusher) Push(_ context.Context, c policy.ClaimPolicy) error { return p.s.Put(c) }
func (p storePusher) Remove(_ context.Context, claimID string) error {
	p.s.Delete(claimID)
	return nil
}

// Docker hands a released machine's address to a later one: the later
// claim's policy must not be refused for the released claim's.
func TestAClaimTakesTheAddressAReleasedClaimHeld(t *testing.T) {
	e := NewPushedEgress(storePusher{policy.NewStore(nil)})
	n := driver.ClaimNetwork{EgressAddress: "10.0.0.2"}
	for _, claim := range []string{"conf-1", "conf-2", "conf-2"} {
		if err := e.Allow(context.Background(), claim, "org", n, []string{"10.0.0.9"}, []string{"example.com"}); err != nil {
			t.Fatalf("%s: %v", claim, err)
		}
	}
}
