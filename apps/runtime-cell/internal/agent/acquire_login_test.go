package agent

import (
	"context"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

func loginBinding() protocol.ClaimAcquireBodyEnvironmentBindingsItem {
	return protocol.ClaimAcquireBodyEnvironmentBindingsItem{
		Consumer: protocol.ClaimAcquireBodyEnvironmentBindingsItemConsumerLogin, Name: "admin", Ref: "pin", Version: 1, EmailRef: ptr("email-pin"),
	}
}

// The cell takes a login binding on a Run's runtime claim, base or PR, and nowhere else.
func TestAcquireTakesLoginBindingsOnRuntimeClaimsOnly(t *testing.T) {
	withLogin := func(consumer protocol.Consumer, side protocol.Side) func(*protocol.ClaimAcquireBody) {
		return func(b *protocol.ClaimAcquireBody) {
			b.Consumer, b.Side = consumer, side
			b.BindingToken = ptr("claim-token-0001")
			b.EnvironmentBindings = []protocol.ClaimAcquireBodyEnvironmentBindingsItem{loginBinding()}
		}
	}
	reader := func(c *Config) {
		c.BindingReader = func(context.Context, string, string, string, string) (string, error) { return "unused", nil }
	}
	for _, side := range []protocol.Side{protocol.SideBase, protocol.SidePr} {
		h := newHarness(t, reader)
		h.ready("c-"+string(side), withLogin(protocol.ConsumerRuntime, side))
	}
	for name, edit := range map[string]func(*protocol.ClaimAcquireBody){
		"suite":   withLogin(protocol.ConsumerSuite, protocol.SideBase),
		"preview": withLogin(protocol.ConsumerPreview, protocol.SideBase),
		"setup":   withLogin(protocol.ConsumerSetup, protocol.SideSetup),
	} {
		h := newHarness(t, reader)
		b := h.acquireBody()
		edit(b)
		if got := nackCode(h.handle("c-"+name, protocol.MessageTypeClaimAcquire, b)); got != "environment_binding_unavailable" {
			t.Fatalf("%s: login binding got %q", name, got)
		}
	}
}
