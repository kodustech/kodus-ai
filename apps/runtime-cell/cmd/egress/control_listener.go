package main

import (
	"context"
	"log/slog"
	"net"
)

// listenControl opens the control port. The egress joins every claim
// network, so a port on all its interfaces is a port on each of them; the
// agent reaches it only through the host's published loopback port, never
// from a claim network. A connection whose peer is in the claim pool is
// closed at accept, before any TLS, and logged.
func listenControl(ctx context.Context, addr string, claimPool []*net.IPNet, log *slog.Logger) (net.Listener, error) {
	l, err := new(net.ListenConfig).Listen(ctx, "tcp", addr)
	if err != nil {
		return nil, err
	}
	return &refuseClaimPeers{Listener: l, pool: claimPool, log: log}, nil
}

// refuseClaimPeers is a listener that never hands over a connection from
// the claim pool.
type refuseClaimPeers struct {
	net.Listener
	pool []*net.IPNet
	log  *slog.Logger
}

func (l *refuseClaimPeers) Accept() (net.Conn, error) {
	for {
		c, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		if !inPool(c.RemoteAddr(), l.pool) {
			return c, nil
		}
		l.log.Warn("control.peer.refused", "why", "a connection from a claim network")
		_ = c.Close()
	}
}

// inPool says whether a TCP peer's address is inside one of the networks.
func inPool(a net.Addr, pool []*net.IPNet) bool {
	tcp, ok := a.(*net.TCPAddr)
	if !ok {
		return false
	}
	ip := tcp.IP
	if v4 := ip.To4(); v4 != nil {
		ip = v4
	}
	for _, n := range pool {
		if n.Contains(ip) {
			return true
		}
	}
	return false
}
