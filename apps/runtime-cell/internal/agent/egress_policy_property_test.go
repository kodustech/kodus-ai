package agent

import (
	"fmt"
	"math/rand"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/netguard"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/policy"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

// A claim's signed policy never names a host the platform denies, whatever the
// lists, approvals, secrets and the claim's kind say; a sealed claim's names
// nothing; and every host asked for is either allowed or reported as refused.
func TestClaimPolicyNeverAllowsADeniedHostAndAccountsForEveryHostAsked(t *testing.T) {
	hosts := []string{
		"registry.npmjs.org", "pypi.org", "github.com", "api.vendor.example", "cdn.sheetjs.com",
		"files.corp.example", "x.internal.corp.example", "internal.corp.example", "proxy.golang.org",
		"Registry.NPMJS.org", "EVIL.corp.example", "store.example", "a-b_c.example.",
	}
	deny, err := netguard.NewDenyList([]string{"files.corp.example", ".internal.corp.example", "evil.corp.example"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	pick := func(r *rand.Rand, n int) []string {
		var out []string
		for range r.Intn(n + 1) {
			out = append(out, hosts[r.Intn(len(hosts))])
		}
		return out
	}
	norm := func(h string) string {
		n, err := policy.NormalizeHost(h)
		if err != nil {
			t.Fatalf("test host %q: %v", h, err)
		}
		return n
	}
	built, sealed, errs, withRefused := 0, 0, 0, 0
	defer func() { t.Logf("built %d sealed %d errors %d with refused hosts %d", built, sealed, errs, withRefused) }()
	for seed := int64(0); seed < 4000; seed++ {
		r := rand.New(rand.NewSource(seed)) //nolint:gosec // G404: fixed seed for reproducible property tests
		rules := EgressRules{Base: pick(r, 3), Build: pick(r, 2), Deny: deny}
		for _, h := range pick(r, 4) {
			rules.Inspect = append(rules.Inspect, policy.InspectRule{Host: norm(h), Paths: []string{"/"}, RefuseUntrusted: r.Intn(2) == 0})
		}
		c := ClaimInfo{
			ClaimID: "claim-1", CellTrusted: r.Intn(2) == 0, Running: r.Intn(2) == 0, Sealed: r.Intn(5) == 0,
			Acquire: protocol.ClaimAcquireBody{
				OrgID: "org-a", EnvironmentID: "env-1",
				Side:          []protocol.Side{protocol.SidePr, protocol.SideSetup}[r.Intn(2)],
				Consumer:      []protocol.Consumer{protocol.ConsumerRuntime, protocol.ConsumerSandbox, protocol.ConsumerSetup}[r.Intn(3)],
				HardExpiresAt: protocol.FormatTime(time.Now().Add(time.Hour)),
			},
			Workload: driver.MachineRef{PrivateAddress: "10.213.0.2"},
			Observer: driver.MachineRef{PrivateAddress: "10.213.0.3"},
			Network:  driver.ClaimNetwork{Sources: []string{"10.213.0.250"}, SourcesTrustCellCA: r.Intn(2) == 0},
		}
		if r.Intn(3) == 0 {
			off := false
			c.Acquire.EgressRecommended = &off
		}
		for _, h := range pick(r, 4) {
			c.ExtraAllow = append(c.ExtraAllow, h)
			if r.Intn(2) == 0 {
				c.ExtraInspect = append(c.ExtraInspect, policy.InspectRule{Host: norm(h), Paths: []string{"/p"}})
			}
		}
		for i, h := range pick(r, 2) {
			c.OrgSecrets = append(c.OrgSecrets, policy.Secret{ID: fmt.Sprintf("s%d", i), Placeholder: "kph_" + strings.Repeat(string(rune('a'+i)), 32), Hosts: []string{norm(h)}})
		}
		if len(c.OrgSecrets) > 0 {
			c.SecretToken = "token-12345678"
		}
		pol, refused, err := rules.ClaimPolicy(c, time.Now())
		label := fmt.Sprintf("seed %d", seed)
		if err != nil {
			// A refusal is allowed; a policy is never half built.
			if len(pol.Allow) != 0 {
				t.Fatalf("%s: error with a policy: %v", label, err)
			}
			errs++
			continue
		}
		built++
		if len(refused) > 0 {
			withRefused++
		}
		reached := slices.Concat(pol.Allow, pol.CredentialHosts, pol.BuildPassthrough)
		for _, in := range pol.Inspected {
			reached = append(reached, in.Host)
		}
		for _, h := range reached {
			if deny.Denies(h) {
				t.Fatalf("%s: the signed policy reaches denied host %q (allow %v)", label, h, pol.Allow)
			}
		}
		if c.Sealed {
			sealed++
			if len(pol.Allow)+len(pol.CredentialHosts)+len(pol.Inspected)+len(pol.BuildPassthrough)+len(pol.Secrets)+len(pol.GoPins) != 0 || !pol.Sealed {
				t.Fatalf("%s: a sealed claim's policy names something to reach: %+v", label, pol)
			}
			continue
		}
		// Everything the policy allows was asked for by the base list, the
		// recommended list, the hub's approvals, a secret, or the cache store.
		asked := map[string]bool{}
		for _, list := range [][]string{rules.Base, rules.RecommendedHosts(), c.ExtraAllow} {
			for _, h := range list {
				asked[norm(h)] = true
			}
		}
		for _, s := range c.OrgSecrets {
			for _, h := range s.Hosts {
				asked[h] = true
			}
		}
		if h := cacheStoreHost(c); h != "" {
			asked[h] = true
		}
		for _, h := range pol.Allow {
			if !asked[h] {
				t.Fatalf("%s: %q is allowed and nobody asked for it", label, h)
			}
		}
		// A sandbox gets the base list only where an inspect rule covers it, so
		// a host asked for by the base list alone may be dropped silently; every
		// other kind keeps each host asked for, as allowed or refused.
		if c.Acquire.Consumer != protocol.ConsumerSandbox {
			listed := map[string]bool{}
			for _, h := range pol.Allow {
				listed[h] = true
			}
			for _, h := range refused {
				listed[h] = true
			}
			want := slices.Concat(rules.Base, c.ExtraAllow)
			if RecommendedOn(c) {
				want = append(want, rules.RecommendedHosts()...)
			}
			for _, h := range want {
				if !listed[norm(h)] {
					t.Fatalf("%s: %q was asked for and is neither allowed nor refused", label, h)
				}
			}
		}
		for _, s := range append(slices.Clone(pol.BuildSources), pol.InspectSources...) {
			if !slices.Contains(pol.Sources, s) {
				t.Fatalf("%s: source %s is not one of the claim's %v", label, s, pol.Sources)
			}
		}
		if !c.CellTrusted && !c.Network.SourcesTrustCellCA && len(pol.InspectSources) != 0 {
			t.Fatalf("%s: inspect sources %v for a claim whose machines do not trust the cell CA", label, pol.InspectSources)
		}
		if slices.Contains(pol.InspectSources, "10.213.0.3") {
			t.Fatalf("%s: the observer is an inspect source", label)
		}
	}
}

// A sandbox that did not ask for the Go proxy never gets it, though the base
// list names it, and a base host with no inspect rule is dropped.
func TestASandboxKeepsABaseHostOnlyWhereAnInspectRuleCoversIt(t *testing.T) {
	for seed := int64(0); seed < 2000; seed++ {
		r := rand.New(rand.NewSource(seed)) //nolint:gosec // G404: fixed seed for reproducible property tests
		pool := []string{"proxy.golang.org", "sum.golang.org", "registry.npmjs.org", "pypi.org", "ghcr.io"}
		var base, asked []string
		var inspect []policy.InspectRule
		for _, h := range pool {
			if r.Intn(2) == 0 {
				base = append(base, h)
			}
			if r.Intn(3) == 0 {
				asked = append(asked, h)
			}
			if r.Intn(2) == 0 {
				inspect = append(inspect, policy.InspectRule{Host: h, Paths: []string{"/"}})
			}
		}
		got := SandboxBase(base, inspect, asked)
		for _, h := range got {
			if !slices.Contains(base, h) {
				t.Fatalf("seed %d: %s was not in the base list", seed, h)
			}
			if !slices.ContainsFunc(inspect, func(x policy.InspectRule) bool { return x.Host == h }) {
				t.Fatalf("seed %d: %s kept without an inspect rule", seed, h)
			}
			if (h == "proxy.golang.org" || h == "sum.golang.org") && !slices.Contains(asked, h) {
				t.Fatalf("seed %d: the Go proxy host %s kept though nobody asked", seed, h)
			}
		}
		for _, h := range base {
			covered := slices.ContainsFunc(inspect, func(x policy.InspectRule) bool { return x.Host == h })
			goHost := h == "proxy.golang.org" || h == "sum.golang.org"
			if covered && (!goHost || slices.Contains(asked, h)) && !slices.Contains(got, h) {
				t.Fatalf("seed %d: %s dropped though inspected", seed, h)
			}
		}
	}
}

// The passthrough operator list is lower-cased, trimmed and never holds an empty entry.
func FuzzBuildPassthroughHostsAreCleanEntries(f *testing.F) {
	f.Add(true, "a.example, B.example ,,")
	f.Add(false, "")
	f.Fuzz(func(t *testing.T, recommended bool, operator string) {
		for _, h := range BuildPassthroughHosts(recommended, operator) {
			if h == "" || h != strings.ToLower(strings.TrimSpace(h)) || strings.Contains(h, ",") {
				t.Fatalf("entry %q", h)
			}
		}
	})
}
