package main

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"strings"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/lifecycle"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/tlsutil"
)

// Outside -dev the proxy refuses to start with no pinned agent, before it
// opens a listener: its control port would answer any certificate of -ca.
func TestStartRefusesAnUnpinnedControlPortOutsideDev(t *testing.T) {
	err := start(context.Background(), new(lifecycle.Group), slog.Default(), nil, flags{})
	if !errors.Is(err, tlsutil.ErrControlPeerRequired) {
		t.Fatalf("no pin, not dev: %v, want ErrControlPeerRequired", err)
	}
}

// The one launcher in this repository passes the pin, so it needs no -dev.
func TestTheDevScriptPinsTheEgressControlPort(t *testing.T) {
	b, err := os.ReadFile("../../scripts/dev-gvisor-cell.sh")
	if err != nil {
		t.Fatal(err)
	}
	cmd := commandOf(t, string(b), "/etc/kodus/egress/egress ")
	if !strings.Contains(cmd, `-agent-cn "$CELL_ID"`) {
		t.Fatalf("the egress is launched without -agent-cn: %s", cmd)
	}
}
