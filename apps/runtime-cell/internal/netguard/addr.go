// Package netguard holds the network rules every piece of the cell's data
// plane applies the same way: which addresses an allowed name may lead to,
// the Kodus deny list, and the answers the cell resolver handed out (so the
// proxy checks a connection against what the VM was actually told).
package netguard

import (
	"fmt"
	"net"
	"strings"
)

// Addresses an allowed name must never lead to. An allowlisted host whose
// DNS the PR author controls could otherwise point at the instance metadata
// service or at anything inside the cell's network.

var (
	cgnat     = mustCIDR("100.64.0.0/10")
	thisNet   = mustCIDR("0.0.0.0/8")
	benchmark = mustCIDR("198.18.0.0/15")
	ietf      = mustCIDR("192.0.0.0/24")
	reserved  = mustCIDR("240.0.0.0/4")
	// NAT64 (RFC 6052 well-known prefix) carries an IPv4 address in its last
	// four bytes: through a translator, 64:ff9b::a9fe:a9fe is the metadata service.
	nat64 = mustCIDR("64:ff9b::/96")
	// Local-use NAT64 (RFC 8215) and 6to4 / Teredo name no public host a claim needs.
	nat64Local = mustCIDR("64:ff9b:1::/48")
	sixToFour  = mustCIDR("2002::/16")
	teredo     = mustCIDR("2001::/32")
	// A cloud's platform endpoint with a public-looking address: Azure's
	// wire server, which answers a VM as the metadata service does. The
	// other clouds' are link-local, CGNAT or IETF-reserved already.
	platformHost = net.IPv4(168, 63, 129, 16)
)

func mustCIDR(s string) *net.IPNet {
	_, n, err := net.ParseCIDR(s)
	if err != nil {
		panic(err)
	}
	return n
}

// ParseCIDRs reads a comma-separated list ("10.20.0.0/24,127.0.0.0/8").
func ParseCIDRs(s string) ([]*net.IPNet, error) {
	var out []*net.IPNet
	for _, part := range strings.Split(s, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		_, n, err := net.ParseCIDR(part)
		if err != nil {
			return nil, fmt.Errorf("cidr %q: %w", part, err)
		}
		out = append(out, n)
	}
	return out, nil
}

// DefaultClaimSubnets is the pool claim networks take their subnets from
// (docker-gvisor's /24s), unless the operator moves it.
const DefaultClaimSubnets = "10.213.0.0/16"

// CheckInternalCIDRs refuses internal networks that overlap a claim
// network's pool. An internal network is one every claim may reach; one that
// covers the pool would let a claim connect to another claim's services.
func CheckInternalCIDRs(internal, claimPool []*net.IPNet) error {
	for _, n := range internal {
		for _, p := range claimPool {
			if n.Contains(p.IP) || p.Contains(n.IP) {
				return fmt.Errorf("internal network %s overlaps the claim networks %s: every claim could reach another claim's services", n, p)
			}
		}
	}
	return nil
}

// ParseInternalCIDRs reads the internal networks and the claim pool (both
// comma-separated) and refuses an internal network inside the pool.
func ParseInternalCIDRs(internal, claimPool string) ([]*net.IPNet, error) {
	in, err := ParseCIDRs(internal)
	if err != nil {
		return nil, err
	}
	pool, err := ParseCIDRs(claimPool)
	if err != nil {
		return nil, fmt.Errorf("claim subnets: %w", err)
	}
	if err := CheckInternalCIDRs(in, pool); err != nil {
		return nil, err
	}
	return in, nil
}

// RefusedDestination says why an egress connection may not go to ip, or "".
// Link-local (the metadata service), a cloud's platform endpoint, multicast
// and unspecified addresses are always refused. Loopback, private, CGNAT and other special ranges are
// refused unless they fall in one of the networks the cell owns (its mirror,
// its evidence endpoint), passed as internal.
func RefusedDestination(ip net.IP, internal []*net.IPNet) string {
	if ip == nil {
		return "no_address"
	}
	if ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() {
		return "link_local"
	}
	if ip.IsUnspecified() || ip.IsMulticast() || ip.IsInterfaceLocalMulticast() {
		return "special_address"
	}
	if ip.To4() == nil {
		if nat64.Contains(ip) {
			return RefusedDestination(net.IP(ip.To16()[12:]), internal)
		}
		if nat64Local.Contains(ip) || sixToFour.Contains(ip) || teredo.Contains(ip) {
			return "special_address"
		}
	}
	v4 := ip.To4()
	if v4 != nil && v4.Equal(platformHost) {
		return "special_address"
	}
	special := ip.IsLoopback() || ip.IsPrivate() ||
		(v4 != nil && (cgnat.Contains(v4) || thisNet.Contains(v4) || benchmark.Contains(v4) || ietf.Contains(v4) || reserved.Contains(v4)))
	if !special {
		return ""
	}
	for _, n := range internal {
		if n.Contains(ip) {
			return ""
		}
	}
	return "internal_address"
}
