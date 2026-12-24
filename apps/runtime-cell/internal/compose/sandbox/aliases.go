package sandbox

import (
	"fmt"
	"maps"
	"net/netip"
	"regexp"
	"slices"
	"strings"
)

// A service's other names (its hostname, the aliases it takes on its
// networks) resolve on Docker through the embedded resolver, which a
// claim's machines never ask (names.go). So the cell writes them in
// extra_hosts too, each at its service's fixed address: the claim's own
// names, seen only by the claim's own services. A name under .internal is
// the cell's (the app, the mirror) and refused; a name that is not a plain
// host name, localhost, a service's name or a name two services take is
// left out, and resolves as it did before.

// hostLabel is one RFC 1123 label, lower case.
var hostLabel = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`)

// cellName reports whether n is in the cell's own namespace: .internal
// names the claim's app and the cell's mirror, and a service never takes one.
func cellName(n string) bool {
	return n == "internal" || strings.HasSuffix(n, ".internal")
}

// honoredName reports whether n, lower case, may stand for a service in
// extra_hosts: a host name of RFC 1123 labels whose last label is not a
// number (an address is not a name), and not localhost.
func honoredName(n string) bool {
	if n == "" || len(n) > 253 || cellName(n) || n == "localhost" || strings.HasSuffix(n, ".localhost") {
		return false
	}
	if _, err := netip.ParseAddr(n); err == nil {
		return false
	}
	labels := strings.Split(n, ".")
	for _, l := range labels {
		if !hostLabel.MatchString(l) {
			return false
		}
	}
	return strings.Trim(labels[len(labels)-1], "0123456789") != ""
}

// otherNames are the names svc gives itself besides its service name, lower
// case, as written: in a repository's file its hostname and the aliases of
// all its networks; in a canonical file only the aliases of the claim's
// network, which Apply wrote from the first (aliasesAt), so a name Apply
// left out never comes back through the hostname it kept.
func otherNames(svc map[string]any, canonical bool) []string {
	var out []string
	if h, ok := svc["hostname"].(string); ok && !canonical {
		out = append(out, strings.ToLower(strings.TrimSpace(h)))
	}
	nets, _ := svc["networks"].(map[string]any)
	for _, k := range sortedKeys(nets) {
		if canonical && k != ClaimNetworkKey {
			continue
		}
		m, _ := nets[k].(map[string]any)
		list, _ := m["aliases"].([]any)
		for _, a := range list {
			if s, ok := a.(string); ok {
				out = append(out, strings.ToLower(strings.TrimSpace(s)))
			}
		}
	}
	return out
}

// checkCellNames refuses a hostname or alias in the cell's namespace: in
// extra_hosts it would shadow the cell's own names for the claim's services.
// The hostname is checked in both files: Docker writes it in the
// container's own hosts file.
func (c *checker) checkCellNames(services map[string]any) {
	for _, name := range sortedKeys(services) {
		svc, _ := services[name].(map[string]any)
		for _, n := range otherNames(svc, false) {
			if cellName(n) {
				c.add("services."+name, fmt.Sprintf("hostname or network alias %q: names under .internal are the cell's, a service may not take one", n))
			}
		}
	}
}

// claimHosts are the names the claim's started services resolve, each at
// its service's address: every service name (addrs), and the other names a
// single started service takes that are honored and not a service's name.
func claimHosts(services map[string]any, addrs map[string]netip.Addr, canonical bool) map[string]netip.Addr {
	if addrs == nil {
		return nil
	}
	owners := map[string][]string{}
	for _, name := range sortedKeys(addrs) {
		svc, _ := services[name].(map[string]any)
		for _, n := range otherNames(svc, canonical) {
			if _, isService := addrs[n]; isService || !honoredName(n) || slices.Contains(owners[n], name) {
				continue
			}
			owners[n] = append(owners[n], name)
		}
	}
	out := maps.Clone(addrs)
	for n, o := range owners {
		if len(o) == 1 {
			out[n] = addrs[o[0]]
		}
	}
	return out
}

// aliasesAt are the names of hosts at a besides service, sorted: what the
// canonical file keeps on the service's claim network, so VerifyCanonical
// reads the same names back.
func aliasesAt(hosts map[string]netip.Addr, service string, a netip.Addr) []any {
	var out []any
	for _, n := range sortedKeys(hosts) {
		if n != service && hosts[n] == a {
			out = append(out, n)
		}
	}
	return out
}
