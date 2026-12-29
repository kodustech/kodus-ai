package netguard

import (
	"net"
	"testing"
	"time"
)

func TestRefusedDestination(t *testing.T) {
	own, _ := ParseCIDRs("10.20.0.0/24")
	cases := map[string]string{
		"169.254.169.254": "link_local",
		"169.254.170.2":   "link_local",
		"0.0.0.0":         "special_address",
		"239.1.1.1":       "special_address",
		"127.0.0.1":       "internal_address",
		"10.0.0.5":        "internal_address",
		"172.16.3.4":      "internal_address",
		"192.168.1.1":     "internal_address",
		"100.64.0.1":      "internal_address",
		"10.20.0.7":       "",
		"93.184.216.34":   "",
		"192.0.2.10":      "",
		// IPv4 spelled as IPv6, and translators that carry an IPv4 address.
		"::ffff:169.254.169.254": "link_local",
		"::ffff:10.0.0.5":        "internal_address",
		"::ffff:127.0.0.1":       "internal_address",
		"64:ff9b::a9fe:a9fe":     "link_local",
		"64:ff9b::a00:5":         "internal_address",
		"64:ff9b::5db8:d822":     "",
		"64:ff9b:1::1":           "special_address",
		"2002:a9fe:a9fe::1":      "special_address",
		"2001:0:4136:e378::1":    "special_address",
		"fe80::1":                "link_local",
		"fd00:ec2::254":          "internal_address",
		"::1":                    "internal_address",
	}
	for ip, want := range cases {
		if got := RefusedDestination(net.ParseIP(ip), own); got != want {
			t.Errorf("%s: %q, want %q", ip, got, want)
		}
	}
	// The metadata service stays refused even inside a network the cell owns.
	all, _ := ParseCIDRs("0.0.0.0/0")
	if got := RefusedDestination(net.ParseIP("169.254.169.254"), all); got != "link_local" {
		t.Errorf("metadata inside an owned network: %q", got)
	}
	// Azure's wire server has a public-looking address and answers a VM as
	// the metadata service does: it used to pass as any internet host. It is
	// refused in every spelling, inside a network the cell owns too.
	for _, ip := range []string{"168.63.129.16", "::ffff:168.63.129.16", "64:ff9b::a83f:8110"} {
		for _, internal := range [][]*net.IPNet{own, all} {
			if got := RefusedDestination(net.ParseIP(ip), internal); got != "special_address" {
				t.Errorf("%s: %q, want special_address", ip, got)
			}
		}
	}
	if got := RefusedDestination(net.ParseIP("168.63.129.17"), own); got != "" {
		t.Errorf("the address next to the platform's: %q", got)
	}
	if _, err := ParseCIDRs("10.0.0.0/33"); err == nil {
		t.Error("bad cidr accepted")
	}
}

func TestDenyList(t *testing.T) {
	for _, h := range []string{
		"api.anthropic.com", "x.blob.core.windows.net", "s3.us-east-1.amazonaws.com", "my.s3.amazonaws.com", "a.ngrok-free.app", "file.io",
		// Every S3 spelling, with and without a bucket in front.
		"bucket.s3.us-east-1.amazonaws.com", "s3-us-west-2.amazonaws.com", "bucket.s3-us-west-2.amazonaws.com",
		"bucket.s3-accelerate.amazonaws.com", "bucket.s3.dualstack.eu-west-1.amazonaws.com", "s3.cn-north-1.amazonaws.com.cn",
		"acct.r2.cloudflarestorage.com", "x.nyc3.digitaloceanspaces.com", "lh3.googleusercontent.com", "webhook.site",
	} {
		if !OnKodusDenyList(h, nil) {
			t.Errorf("%s not denied", h)
		}
	}
	for _, h := range []string{"registry.npmjs.org", "s3tools.example.com", "ec2.us-east-1.amazonaws.com"} {
		if OnKodusDenyList(h, nil) {
			t.Errorf("%s over-denied", h)
		}
	}
	owned := ParseOwnedHosts(" Cell-Evidence.s3.amazonaws.com. ,")
	if OnKodusDenyList("cell-evidence.s3.amazonaws.com", owned) {
		t.Fatal("the cell's own bucket is denied (owned hosts must be normalized)")
	}
}

func TestAnswersAreScopedAndExpire(t *testing.T) {
	now := time.Unix(1000, 0)
	a := NewAnswers(func() time.Time { return now })
	a.Record("c1", "cdn.example", []net.IP{net.ParseIP("192.0.2.1"), net.ParseIP("2001:db8::1")}, 0)
	a.Record("c1", "cdn.example", []net.IP{net.ParseIP("192.0.2.2")}, time.Minute)
	if !a.Handed("c1", "cdn.example", net.ParseIP("192.0.2.1")) || !a.Handed("c1", "cdn.example", net.ParseIP("192.0.2.2")) {
		t.Fatal("a rotated answer was forgotten")
	}
	if a.Handed("c2", "cdn.example", net.ParseIP("192.0.2.1")) || a.Handed("c1", "other.example", net.ParseIP("192.0.2.1")) {
		t.Fatal("answers leak across claims or names")
	}
	if a.Handed("c1", "cdn.example", net.ParseIP("2001:db8::1")) {
		t.Fatal("IPv6 recorded")
	}
	now = now.Add(minAnswerTTL + answerGrace + time.Second)
	if a.Handed("c1", "cdn.example", net.ParseIP("192.0.2.1")) {
		t.Fatal("expired answer still counts")
	}
	if !a.Handed("c1", "cdn.example", net.ParseIP("192.0.2.2")) {
		t.Fatal("the longer TTL expired early")
	}
	a.ForgetClaim("c1")
	if a.Handed("c1", "cdn.example", net.ParseIP("192.0.2.2")) {
		t.Fatal("forgotten claim still answers")
	}
}

func TestDenyListAddsTheOperatorsHosts(t *testing.T) {
	deny, err := NewDenyList([]string{"Files.Corp.Example.", ".internal.example"}, ParseOwnedHosts("evidence.s3.amazonaws.com,files.corp.example"))
	if err != nil {
		t.Fatal(err)
	}
	var zero DenyList
	cases := []struct {
		list DenyList
		host string
		want bool
	}{
		{zero, "pastebin.com", true},               // the zero value is the Kodus list
		{zero, "registry.npmjs.org", false},        // and nothing else
		{deny, "api.anthropic.com", true},          // the Kodus list stays under the operator's additions
		{deny, "files.corp.example", true},         // an operator entry beats owned: denied on purpose
		{deny, "internal.example", true},           // .domain denies the domain itself
		{deny, "git.internal.example", true},       // and every name under it
		{deny, "notinternal.example", false},       // but not a name that only ends the same
		{deny, "evidence.s3.amazonaws.com", false}, // owned passes the Kodus list
		{deny, "other.s3.amazonaws.com", true},
	}
	for _, c := range cases {
		if got := c.list.Denies(c.host); got != c.want {
			t.Errorf("Denies(%s) = %v, want %v", c.host, got, c.want)
		}
	}
}

func TestDenyListRefusesWhatItCannotSayExactly(t *testing.T) {
	for _, entry := range []string{"*.corp.example", "corp.*", "a b.example", ".", "bad/host"} {
		if _, err := NewDenyList([]string{entry}, nil); err == nil {
			t.Errorf("NewDenyList accepted %q", entry)
		}
	}
}

// An -internal-cidrs that covered the claim pool used to be taken: every
// claim could then connect to another claim's services through the proxy.
func TestInternalCIDRsMayNotOverlapTheClaimPool(t *testing.T) {
	for _, bad := range []string{"10.0.0.0/8", "10.213.7.0/24", "10.213.0.0/16", "172.16.0.0/12,10.213.200.9/32"} {
		if _, err := ParseInternalCIDRs(bad, DefaultClaimSubnets); err == nil {
			t.Errorf("%s overlapping %s was taken", bad, DefaultClaimSubnets)
		}
	}
	got, err := ParseInternalCIDRs("10.20.0.0/24,127.0.0.0/8", DefaultClaimSubnets)
	if err != nil || len(got) != 2 {
		t.Fatalf("disjoint networks: %v %v", got, err)
	}
	if _, err := ParseInternalCIDRs("10.20.0.0/24", "10.20.0.0/16"); err == nil {
		t.Fatal("a moved pool is not checked")
	}
	if _, err := ParseInternalCIDRs("", "not-a-cidr"); err == nil {
		t.Fatal("a bad pool was taken")
	}
}
