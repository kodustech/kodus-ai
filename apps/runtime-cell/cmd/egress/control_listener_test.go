package main

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/netguard"
)

// Threat: a claim's machine reaches the egress's control port. The egress
// joins every claim network, and its control port listened on all of them
// (-control :9443), so any machine could open a connection to it and probe
// its TLS (mTLS pinned to the agent, but still a surface on every claim
// network). The agent reaches it only through the host's published
// loopback port. Now a connection from the claim pool is closed at accept.
func TestTheControlPortRefusesAMachineOnAClaimNetwork(t *testing.T) {
	for name, tc := range map[string]struct {
		pool    string
		refused bool
	}{
		"a peer inside the claim pool": {pool: "127.0.0.0/8", refused: true},
		"the agent, outside the pool":  {pool: netguard.DefaultClaimSubnets, refused: false},
	} {
		t.Run(name, func(t *testing.T) {
			pool, err := netguard.ParseCIDRs(tc.pool)
			if err != nil {
				t.Fatal(err)
			}
			l, err := listenControl(context.Background(), "127.0.0.1:0", pool, slog.New(slog.DiscardHandler))
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = l.Close() }()
			accepted := make(chan net.Conn, 1)
			go func() {
				c, err := l.Accept()
				if err == nil {
					accepted <- c
				}
			}()
			c, err := net.Dial("tcp", l.Addr().String())
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = c.Close() }()
			select {
			case s := <-accepted:
				_ = s.Close()
				if tc.refused {
					t.Fatal("a connection from the claim pool reached the control server")
				}
			case <-time.After(300 * time.Millisecond):
				if !tc.refused {
					t.Fatal("the agent's connection was not accepted")
				}
				// The refused peer sees its connection closed.
				_ = c.SetReadDeadline(time.Now().Add(time.Second))
				if _, err := c.Read(make([]byte, 1)); !errors.Is(err, io.EOF) {
					t.Fatalf("refused peer read %v, want EOF", err)
				}
			}
		})
	}
}
