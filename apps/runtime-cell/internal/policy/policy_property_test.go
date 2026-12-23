package policy

import (
	"bytes"
	"crypto/ed25519"
	"encoding/json"
	"fmt"
	"math/rand"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// referenceHost is NormalizeHost as its comment says it: ASCII only, lower
// case, one trailing dot dropped, labels of 1..63 of [a-z0-9_-], 1..253 in all.
var referenceLabel = regexp.MustCompile(`^[a-z0-9_-]+$`)

var prefixPatterns sync.Map

func referenceHost(h string) (string, bool) {
	h = strings.Trim(h, " \t\n\v\f\r")
	var b strings.Builder
	for i := 0; i < len(h); i++ {
		c := h[i]
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		b.WriteByte(c)
	}
	h = strings.TrimSuffix(b.String(), ".")
	if h == "" || len(h) > 253 {
		return "", false
	}
	for _, l := range strings.Split(h, ".") {
		if l == "" || len(l) > 63 || !referenceLabel.MatchString(l) {
			return "", false
		}
	}
	return h, true
}

func randomHost(rng *rand.Rand, alphabet []string) string {
	var b strings.Builder
	for n := rng.Intn(14); n > 0; n-- {
		b.WriteString(alphabet[rng.Intn(len(alphabet))])
	}
	return b.String()
}

var asciiAlphabetNoSpace = []string{"a", "b", "c", "Z", "A", "0", "9", "-", "_", ".", ".", ".", "*", "!", "/", ":", "@", "\x00", "\t", " "}

func TestNormalizeHostEqualsTheASCIIReference(t *testing.T) {
	rng := rand.New(rand.NewSource(1)) //nolint:gosec // G404: a fixed seed, so a failure repeats
	accepted := 0
	for i := 0; i < 60000; i++ {
		h := randomHost(rng, asciiAlphabetNoSpace)
		want, ok := referenceHost(h)
		got, err := NormalizeHost(h)
		if ok != (err == nil) || ok && got != want {
			t.Fatalf("%q: got %q %v, reference %q %v", h, got, err, want, ok)
		}
		if ok {
			accepted++
		}
	}
	if accepted < 2000 {
		t.Fatalf("only %d accepted hosts: the generator is too hostile", accepted)
	}
}

// NormalizeHost says it refuses anything that is not a plain ASCII host name.
// A letter that lower-cases to ASCII (U+212A, U+0130) and a name wrapped in a
// Unicode space (U+00A0, U+0085, U+2003) are refused: the ASCII check reads the
// name as given, before any case folding or trimming.
func TestNormalizeHostRefusesWhatIsNotPlainASCII(t *testing.T) {
	for _, h := range []string{"a\u212a.example", "\u0130.example", "\u00a0a.example", "a.example\u0085", "\u2003a.example"} {
		if n, err := NormalizeHost(h); err == nil {
			t.Errorf("%q was accepted as %q", h, n)
		}
	}
}

func TestMergeAllowEqualsAReferenceAndIgnoresOrder(t *testing.T) {
	rng := rand.New(rand.NewSource(2)) //nolint:gosec // G404: a fixed seed, so a failure repeats
	words := []string{"a.test", "B.TEST", "c.test.", "d_e.test", "*.test", "a.test", "bad host", "x..y", "", "e.test", "A.test.", "-f.test", "1.2.3.4", "G.test"}
	var ok, bad int
	for i := 0; i < 20000; i++ {
		pick := func() []string {
			var l []string
			for n := rng.Intn(6); n > 0; n-- {
				l = append(l, words[rng.Intn(len(words))])
			}
			return l
		}
		base, extra := pick(), pick()
		var want []string
		wantErr := false
		for _, h := range append(slices.Clone(base), extra...) {
			n, good := referenceHost(h)
			if !good || strings.Contains(h, "*") {
				wantErr = true
				break
			}
			if !slices.Contains(want, n) {
				want = append(want, n)
			}
		}
		slices.Sort(want)
		got, err := MergeAllow(base, extra)
		if wantErr != (err != nil) {
			t.Fatalf("%q + %q: error %v, reference error %v", base, extra, err, wantErr)
		}
		if wantErr {
			bad++
			continue
		}
		ok++
		if len(got) != len(want) || len(want) > 0 && !slices.Equal(got, want) {
			t.Fatalf("%q + %q: got %q, want %q", base, extra, got, want)
		}
		swapped, _ := MergeAllow(extra, base)
		again, _ := MergeAllow(got, nil)
		if len(swapped) != len(got) || len(again) != len(got) || len(got) > 0 && (!slices.Equal(swapped, got) || !slices.Equal(again, got)) {
			t.Fatalf("%q + %q: not commutative or not idempotent: %q %q %q", base, extra, got, swapped, again)
		}
	}
	if ok < 500 || bad < 500 {
		t.Fatalf("generator reached %d accepted and %d refused lists", ok, bad)
	}
}

// pathReference is the rule's prefix test written from its comment: a "*"
// segment of the prefix stands for one non-empty segment, every other segment
// but the last must be equal, and the last one matches as a prefix.
func pathReference(p, prefix string) bool {
	segs := strings.Split(prefix, "/")
	re := make([]string, len(segs))
	for i, s := range segs {
		if s == "*" {
			re[i] = `[^/]+`
		} else {
			re[i] = regexp.QuoteMeta(s)
		}
	}
	pattern := "^" + strings.Join(re, "/")
	if !strings.Contains(prefix, "*") {
		return strings.HasPrefix(p, prefix)
	}
	compiled, ok := prefixPatterns.Load(pattern)
	if !ok {
		compiled, _ = prefixPatterns.LoadOrStore(pattern, regexp.MustCompile(pattern))
	}
	return compiled.(*regexp.Regexp).MatchString(p)
}

func TestPathUnderEqualsARegexpReference(t *testing.T) {
	rng := rand.New(rand.NewSource(3)) //nolint:gosec // G404: a fixed seed, so a failure repeats
	segs := []string{"a", "b", "ab", "*", "", "x-1", "releases", "download"}
	gen := func(star bool) string {
		var parts []string
		for n := 1 + rng.Intn(5); n > 0; n-- {
			s := segs[rng.Intn(len(segs))]
			if s == "*" && !star {
				s = "a"
			}
			parts = append(parts, s)
		}
		return "/" + strings.Join(parts, "/")
	}
	var matched, unmatched int
	for i := 0; i < 80000; i++ {
		p, prefix := gen(false), gen(true)
		if got, want := pathUnder(p, prefix), pathReference(p, prefix); got != want {
			t.Fatalf("pathUnder(%q, %q) = %v, reference %v", p, prefix, got, want)
		} else if got {
			matched++
		} else {
			unmatched++
		}
	}
	if matched < 2000 || unmatched < 2000 {
		t.Fatalf("generator reached %d matches and %d misses", matched, unmatched)
	}
}

// Whatever the request, a rule that lets it out lets out only a read under its
// paths (or a git fetch when asked), with no body, on a clean path that is
// none of the rule's except paths and no push.
func TestPermitsNeverLetsOutAnythingButACleanReadUnderItsPaths(t *testing.T) {
	rng := rand.New(rand.NewSource(4)) //nolint:gosec // G404: a fixed seed, so a failure repeats
	segs := []string{"a", "b", "a", "b", "x", "pkg", "pkg", "releases", "releases", "-", ".", "..", "", "git-receive-pack", "git-upload-pack", "info", "refs", "a\\b"}
	queries := []string{"", "service=git-upload-pack", "service=git-receive-pack", "q=1", "a=git-receive-pack"}
	methods := []string{"GET", "HEAD", "POST", "PUT", "DELETE", "PATCH", "CONNECT", "get"}
	rules := []InspectRule{
		{Host: "h", Paths: []string{"/"}, ExceptPaths: []string{"/-/"}},
		{Host: "h", Paths: []string{"/pkg/*/releases/", "/a"}, ExceptPaths: []string{"/a/b"}},
		{Host: "h", Paths: []string{"/x"}, GitFetch: true},
		{Host: "h", Paths: []string{"/*/*/"}},
	}
	var allowed, refused int
	for i := 0; i < 120000; i++ {
		var parts []string
		for n := rng.Intn(6); n > 0; n-- {
			parts = append(parts, segs[rng.Intn(len(segs))])
		}
		u := &url.URL{Scheme: "https", Host: "h", Path: "/" + strings.Join(parts, "/"), RawQuery: queries[rng.Intn(len(queries))]}
		if rng.Intn(40) == 0 {
			u.Opaque = "//x"
		}
		method := methods[rng.Intn(len(methods))]
		length := []int64{0, 0, 0, -1, 5}[rng.Intn(5)]
		rule := rules[rng.Intn(len(rules))]
		why := rule.Permits(method, u, length)
		if why != "" {
			refused++
			continue
		}
		allowed++
		p := u.Path
		fetch := rule.GitFetch && (method == "GET" && strings.HasSuffix(p, "/info/refs") && u.RawQuery == "service=git-upload-pack" || method == "POST" && strings.HasSuffix(p, "/git-upload-pack"))
		switch {
		case u.Opaque != "" || u.Path == "":
			t.Fatalf("%s %s allowed with no readable path", method, u)
		case strings.Contains(p, "//") || strings.Contains(p, `\`) || hasDotSegmentReference(p) || !strings.HasPrefix(p, "/"):
			t.Fatalf("%s %s allowed with an unclean path", method, u)
		case strings.HasSuffix(p, "/git-receive-pack") || strings.Contains(u.RawQuery, "git-receive-pack"):
			t.Fatalf("%s %s allowed as a push", method, u)
		case fetch:
		case method != http.MethodGet && method != http.MethodHead:
			t.Fatalf("%s %s allowed: not a read", method, u)
		case length != 0:
			t.Fatalf("%s %s allowed with a body (%d)", method, u, length)
		default:
			for _, x := range rule.ExceptPaths {
				if pathReference(p, x) {
					t.Fatalf("%s %s allowed under except path %s", method, u, x)
				}
			}
			under := false
			for _, x := range rule.Paths {
				under = under || pathReference(p, x)
			}
			if !under {
				t.Fatalf("%s %s allowed outside the paths %v", method, u, rule.Paths)
			}
		}
	}
	if allowed < 2000 || refused < 2000 {
		t.Fatalf("generator reached %d allowed and %d refused", allowed, refused)
	}
}

func hasDotSegmentReference(p string) bool {
	return slices.Contains(strings.Split(p, "/"), ".") || slices.Contains(strings.Split(p, "/"), "..")
}

func FuzzPermitsLetsOutOnlyCleanReads(f *testing.F) {
	for _, s := range []string{"https://h/a/b", "https://h/a/../b", "https://h//a", "https://h/a%2f..%2fb", "https:@evil/x", "https://h/x/git-upload-pack", "https://h/a/b?service=git-receive-pack", "https://h/a\\b"} {
		f.Add(s, "GET", int64(0))
		f.Add(s, "POST", int64(-1))
	}
	rule := InspectRule{Host: "h", Paths: []string{"/a", "/*/*/x"}, ExceptPaths: []string{"/a/b"}}
	f.Fuzz(func(t *testing.T, raw, method string, length int64) {
		u, err := url.Parse(raw)
		if err != nil {
			return
		}
		if rule.Permits(method, u, length) != "" {
			return
		}
		p := u.Path
		if u.Opaque != "" || !strings.HasPrefix(p, "/") || strings.Contains(p, "//") || strings.Contains(p, `\`) || hasDotSegmentReference(p) {
			t.Fatalf("%q allowed with path %q", raw, p)
		}
		if method != http.MethodGet && method != http.MethodHead || length != 0 {
			t.Fatalf("%q allowed as %s with length %d", raw, method, length)
		}
		if pathReference(p, "/a/b") || (!pathReference(p, "/a") && !pathReference(p, "/*/*/x")) {
			t.Fatalf("%q allowed on the wrong side of the paths", raw)
		}
	})
}

func FuzzNormalizeHostAcceptsOnlyPlainASCIINames(f *testing.F) {
	for _, s := range []string{"a.test", "A.TEST.", "a\u212a.test", "\u0130.test", "\u00a0a.test", "a..b", "", strings.Repeat("a", 64) + ".test", "a b.test"} {
		f.Add(s)
	}
	f.Fuzz(func(t *testing.T, h string) {
		got, err := NormalizeHost(h)
		if err != nil {
			return
		}
		if again, err := NormalizeHost(got); err != nil || again != got {
			t.Fatalf("%q normalized to %q, which does not normalize to itself (%q, %v)", h, got, again, err)
		}
		want, ok := referenceHost(h)
		if ok && want != got {
			t.Fatalf("%q: got %q, reference %q", h, got, want)
		}
		if !ok {
			for i := 0; i < len(got); i++ {
				if got[i] >= 0x80 {
					t.Fatalf("%q normalized to non-ASCII %q", h, got)
				}
			}
			t.Fatalf("%q accepted as %q but the reference refuses it", h, got)
		}
	})
}

// A store under any order of pushes, deletes, sweeps and clock moves agrees
// with a plain model: a source answers for the one claim whose live policy
// holds it, an older policy never replaces a newer one, and a deleted claim
// stays out until its tombstone ends.
func TestStoreAgreesWithAModelUnderRandomCommands(t *testing.T) {
	type mclaim struct {
		sources           []string
		issued, expiresAt time.Time
	}
	for seed := int64(0); seed < 400; seed++ {
		rng := rand.New(rand.NewSource(seed)) //nolint:gosec // G404: a fixed seed, so a failure repeats
		t0 := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
		now := t0
		store := NewStore(func() time.Time { return now })
		model := map[string]mclaim{}
		tomb := map[string][2]time.Time{}
		claims := []string{"c1", "c2", "c3"}
		srcs := []string{"10.0.0.1", "10.0.0.2", "10.0.0.3", "10.0.0.4"}
		for step := 0; step < 60; step++ {
			switch op := rng.Intn(10); {
			case op < 5:
				id := claims[rng.Intn(3)]
				var ss []string
				for _, i := range rng.Perm(4)[:1+rng.Intn(2)] {
					ss = append(ss, srcs[i])
				}
				p := ClaimPolicy{ClaimID: id, Sources: ss, IssuedAt: now.Add(time.Duration(rng.Intn(7)-3) * time.Minute), ExpiresAt: now.Add(time.Duration(rng.Intn(9)-1) * time.Minute * 10)}
				// the model
				var want error
				if tb, ok := tomb[id]; ok && !p.IssuedAt.After(tb[0]) {
					want = ErrStale
				} else if old, ok := model[id]; ok && p.IssuedAt.Before(old.issued) {
					want = ErrStale
				} else {
					for _, s := range ss {
						stop := false
						for oid, oc := range model {
							if oid != id && slices.Contains(oc.sources, s) {
								if !now.Before(oc.expiresAt) {
									delete(model, oid)
									continue
								}
								want, stop = fmt.Errorf("owned"), true
							}
						}
						if stop {
							break
						}
					}
				}
				err := store.Put(p)
				if (err != nil) != (want != nil) {
					t.Fatalf("seed %d step %d: Put %v, model %v", seed, step, err, want)
				}
				if want == nil {
					delete(tomb, id)
					model[id] = mclaim{ss, p.IssuedAt, p.ExpiresAt}
				}
			case op < 7:
				id := claims[rng.Intn(3)]
				until := now.Add(time.Hour)
				if old, ok := model[id]; ok && old.expiresAt.After(until) {
					until = old.expiresAt
				}
				delete(model, id)
				tomb[id] = [2]time.Time{now, until}
				store.Delete(id)
			case op < 8:
				now = now.Add(time.Duration(rng.Intn(50)) * time.Minute)
			default:
				got := store.Sweep()
				var want []string
				for id, c := range model {
					if !now.Before(c.expiresAt) {
						want = append(want, id)
						delete(model, id)
					}
				}
				for id, tb := range tomb {
					if !now.Before(tb[1]) {
						delete(tomb, id)
					}
				}
				slices.Sort(want)
				if !slices.Equal(got, want) && (len(got) != 0 || len(want) != 0) {
					t.Fatalf("seed %d step %d: Sweep %v, model %v", seed, step, got, want)
				}
			}
			for _, id := range claims {
				c, ok := model[id]
				live := ok && now.Before(c.expiresAt)
				if _, got := store.ForClaim(id); got != live {
					t.Fatalf("seed %d step %d: ForClaim(%s) = %v, model %v", seed, step, id, got, live)
				}
			}
			for _, s := range srcs {
				owner := ""
				for id, c := range model {
					if slices.Contains(c.sources, s) && now.Before(c.expiresAt) {
						if owner != "" {
							t.Fatalf("model has two live owners of %s", s)
						}
						owner = id
					}
				}
				p, got := store.ForSource(netIP(s))
				if got != (owner != "") || got && p.ClaimID != owner {
					t.Fatalf("seed %d step %d: ForSource(%s) = %q %v, model %q", seed, step, s, p.ClaimID, got, owner)
				}
			}
		}
	}
}

// Whatever Spec a claim is built from, the signed policy never names a host
// the deny list refuses, holds exact normalized hosts only, keeps every
// credential and secret host on the allowlist, and a sealed claim names
// nothing; it round-trips through Sign and Verify, and no one-byte edit of the
// signed bytes or the signature verifies.
func TestBuildNeverSignsADeniedHostAndNoEditVerifies(t *testing.T) {
	rng := rand.New(rand.NewSource(5)) //nolint:gosec // G404: a fixed seed, so a failure repeats
	pub, priv, _ := ed25519.GenerateKey(nil)
	_, otherPriv, _ := ed25519.GenerateKey(nil)
	hosts := []string{"a.test", "b.test", "C.test", "deny.test", "d.deny.test", "e.test.", "f.test", "bad host", "*.test", "g-1.test"}
	denied := func(h string) bool { return strings.Contains(h, "deny") }
	now := time.Now()
	var built, sealed, secrets int
	for i := 0; i < 1500; i++ {
		pick := func(n int) []string {
			var l []string
			for k := rng.Intn(n); k > 0; k-- {
				l = append(l, hosts[rng.Intn(len(hosts))])
			}
			return l
		}
		spec := Spec{
			ClaimID: "c", OrgID: "o", Phase: PhaseBuild, Sources: []string{"10.1.0.1", "10.1.0.2"}, Base: pick(5), Extra: pick(4),
			ExpiresAt: now.Add(time.Hour), IssuedAt: now, Sealed: rng.Intn(8) == 0,
			InspectSources: []string{"10.1.0.1"}, BuildSources: []string{"10.1.0.2"}, BuildPassthrough: pick(3), BuildTrusted: rng.Intn(2) == 0,
		}
		for k := rng.Intn(3); k > 0; k-- {
			ph, _ := NewPlaceholder()
			spec.Secrets = append(spec.Secrets, Secret{ID: fmt.Sprintf("s%d", k), Placeholder: ph, Hosts: pick(3)})
		}
		if len(spec.Secrets) > 0 {
			spec.SecretToken = "token-abcdefgh"
		}
		for k := rng.Intn(3); k > 0; k-- {
			spec.Inspect = append(spec.Inspect, InspectRule{Host: hosts[rng.Intn(len(hosts))], Paths: []string{"/"}})
		}
		p, refused, err := Build(spec, denied)
		if err != nil {
			continue
		}
		built++
		for _, h := range refused {
			if !denied(h) {
				t.Fatalf("refused %q, which the deny list allows", h)
			}
		}
		all := slices.Concat(p.Allow, p.CredentialHosts, p.BuildPassthrough)
		for _, s := range p.Secrets {
			all = append(all, s.Hosts...)
			if len(s.Hosts) == 0 {
				t.Fatalf("secret %s kept with no host", s.ID)
			}
			for _, h := range s.Hosts {
				if !p.Injects(h) || !p.Allows(h) {
					t.Fatalf("secret host %s is not a credential host on the allowlist", h)
				}
			}
		}
		for _, r := range p.Inspected {
			all = append(all, r.Host)
			if !p.Allows(r.Host) {
				t.Fatalf("inspected host %s is off the allowlist", r.Host)
			}
		}
		for _, h := range all {
			if denied(h) {
				t.Fatalf("the policy names the denied host %q", h)
			}
			if n, err := NormalizeHost(h); err != nil || n != h || strings.Contains(h, "*") {
				t.Fatalf("host %q is not an exact normalized host", h)
			}
		}
		if !slices.IsSorted(p.Allow) || len(slices.Compact(slices.Clone(p.Allow))) != len(p.Allow) {
			t.Fatalf("allowlist not sorted and unique: %q", p.Allow)
		}
		if p.Sealed {
			sealed++
			if len(p.Allow)+len(p.CredentialHosts)+len(p.Secrets)+len(p.Inspected)+len(p.BuildPassthrough)+len(p.GoPins)+len(p.ImagePins) != 0 || p.AppAddress != "" || p.SecretToken != "" {
				t.Fatalf("a sealed policy names something: %+v", p)
			}
		}
		if len(p.Secrets) == 0 && p.SecretToken != "" {
			t.Fatal("a token without secrets was kept")
		}
		if len(p.Secrets) > 0 {
			secrets++
		}
		signed, err := Sign(priv, p)
		if err != nil {
			t.Fatalf("Sign: %v", err)
		}
		back, err := Verify(pub, signed, now)
		if err != nil {
			t.Fatalf("Verify: %v", err)
		}
		a, _ := json.Marshal(p)
		b, _ := json.Marshal(back)
		if !bytes.Equal(a, b) {
			t.Fatalf("round trip changed the policy:\n%s\n%s", a, b)
		}
		if i%10 != 0 {
			continue
		}
		if _, err := Verify(pub, signed, now.Add(2*time.Hour)); err == nil {
			t.Fatal("an expired policy verified")
		}
		if other, _ := Sign(otherPriv, p); other.Signature != nil {
			if _, err := Verify(pub, other, now); err == nil {
				t.Fatal("another key's signature verified")
			}
		}
		for j := range signed.Policy {
			m := Signed{Policy: slices.Clone(signed.Policy), Signature: signed.Signature}
			m.Policy[j] ^= 1 << uint(rng.Intn(8))
			if _, err := Verify(pub, m, now); err == nil {
				t.Fatalf("an edit at byte %d verified", j)
			}
		}
		for j := range signed.Signature {
			m := Signed{Policy: signed.Policy, Signature: slices.Clone(signed.Signature)}
			m.Signature[j] ^= 1
			if _, err := Verify(pub, m, now); err == nil {
				t.Fatalf("a signature edit at byte %d verified", j)
			}
		}
	}
	if built < 300 || sealed < 20 || secrets < 100 {
		t.Fatalf("generator reached %d policies, %d sealed, %d with secrets", built, sealed, secrets)
	}
}

func netIP(s string) net.IP { return net.ParseIP(s) }
