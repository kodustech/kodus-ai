package main

import (
	"errors"
	"log/slog"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/tlsutil"
)

// Outside -dev the injector refuses a control port with no pinned agent: it would
// answer any certificate of -ca. With -dev it gets past that refusal.
func TestTheControlPortRefusesNoPinOutsideDev(t *testing.T) {
	if _, err := controlTLS(slog.Default(), "c", "k", "ca", tlsutil.Peer{}, false); !errors.Is(err, tlsutil.ErrControlPeerRequired) {
		t.Fatalf("no pin, not dev: %v, want ErrControlPeerRequired", err)
	}
	if _, err := controlTLS(slog.Default(), "c", "k", "ca", tlsutil.Peer{}, true); errors.Is(err, tlsutil.ErrControlPeerRequired) {
		t.Fatalf("no pin, dev: refused: %v", err)
	}
}
