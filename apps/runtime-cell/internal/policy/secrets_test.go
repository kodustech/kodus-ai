package policy

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"testing"
	"time"
)

func secretSpec(t *testing.T, secrets ...Secret) Spec {
	t.Helper()
	return Spec{
		ClaimID: "claim-1", OrgID: "org-a", Phase: PhaseBuild, Sources: []string{"10.0.0.2"},
		Base: []string{"registry.npmjs.org"}, ExpiresAt: time.Now().Add(time.Hour), IssuedAt: time.Now(), Secrets: secrets,
	}
}

func placeholder(t *testing.T) string {
	t.Helper()
	p, err := NewPlaceholder()
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func TestSecretHostsBecomeReachableThroughTheInjectorOnly(t *testing.T) {
	p, _, err := Build(secretSpec(t, Secret{ID: "npm", Placeholder: placeholder(t), Hosts: []string{"NPM.Corp.Example."}}), nil)
	if err != nil {
		t.Fatal(err)
	}
	if !p.Allows("npm.corp.example") || !p.Injects("npm.corp.example") || p.Injects("registry.npmjs.org") {
		t.Fatalf("allow %v credential %v", p.Allow, p.CredentialHosts)
	}
	if got := p.SecretsFor("npm.corp.example"); len(got) != 1 || got[0].ID != "npm" {
		t.Fatalf("secrets for the host: %v", got)
	}
}

func TestDeniedSecretHostNeverCarriesTheSecret(t *testing.T) {
	denied := func(h string) bool { return h == "pastebin.com" }
	p, refused, err := Build(secretSpec(t,
		Secret{ID: "leaky", Placeholder: placeholder(t), Hosts: []string{"pastebin.com"}},
		Secret{ID: "npm", Placeholder: placeholder(t), Hosts: []string{"pastebin.com", "npm.corp.example"}},
	), denied)
	if err != nil {
		t.Fatal(err)
	}
	if p.Allows("pastebin.com") || p.Injects("pastebin.com") || !slices.Contains(refused, "pastebin.com") {
		t.Fatalf("allow %v credential %v refused %v", p.Allow, p.CredentialHosts, refused)
	}
	if len(p.Secrets) != 1 || p.Secrets[0].ID != "npm" || !slices.Equal(p.Secrets[0].Hosts, []string{"npm.corp.example"}) {
		t.Fatalf("secrets %v", p.Secrets)
	}
}

func TestSecretWithAWildcardHostIsRefused(t *testing.T) {
	if _, _, err := Build(secretSpec(t, Secret{ID: "npm", Placeholder: placeholder(t), Hosts: []string{"*.corp.example"}}), nil); err == nil {
		t.Fatal("a wildcard secret host was accepted")
	}
}

func TestVerifyRefusesASecretTheInjectorWouldNotServe(t *testing.T) {
	pub, key, _ := ed25519.GenerateKey(rand.Reader)
	good, _, err := Build(secretSpec(t, Secret{ID: "npm", Placeholder: placeholder(t), Hosts: []string{"npm.corp.example"}}), nil)
	if err != nil {
		t.Fatal(err)
	}
	for name, mutate := range map[string]func(*ClaimPolicy){
		"host not a credential host": func(p *ClaimPolicy) { p.Secrets[0].Hosts = []string{"registry.npmjs.org"} },
		"guessable placeholder":      func(p *ClaimPolicy) { p.Secrets[0].Placeholder = "npm-token" },
		"repeated placeholder": func(p *ClaimPolicy) {
			p.Secrets = append(p.Secrets, Secret{ID: "other", Placeholder: p.Secrets[0].Placeholder, Hosts: p.Secrets[0].Hosts})
		},
		"id outside the store layout": func(p *ClaimPolicy) { p.Secrets[0].ID = "../npm" },
	} {
		p := good
		p.Secrets = slices.Clone(good.Secrets)
		mutate(&p)
		raw, _ := json.Marshal(p)
		if _, err := Verify(pub, Signed{Policy: raw, Signature: ed25519.Sign(key, raw)}, time.Now()); err == nil {
			t.Errorf("%s: verified", name)
		}
	}
}

func TestPlaceholdersAreRandomAndOfTheirOwnForm(t *testing.T) {
	a, b := placeholder(t), placeholder(t)
	if a == b || !ValidPlaceholder(a) || !ValidPlaceholder(b) {
		t.Fatalf("%q %q", a, b)
	}
}

const syntheticClaimToken = "s.syntheticClaimToken0123456789"

func TestTheClaimTokenRidesTheSignedPolicyOnlyWithASecretThatSurvives(t *testing.T) {
	spec := secretSpec(t, Secret{ID: "npm", Placeholder: placeholder(t), Hosts: []string{"npm.corp.example"}})
	spec.SecretToken = syntheticClaimToken
	p, _, err := Build(spec, nil)
	if err != nil {
		t.Fatal(err)
	}
	if p.SecretToken != syntheticClaimToken {
		t.Fatal("the token did not reach the policy")
	}
	// Every secret's host denied: no secret, so no token to read one with.
	spec = secretSpec(t, Secret{ID: "npm", Placeholder: placeholder(t), Hosts: []string{"pastebin.com"}})
	spec.SecretToken = syntheticClaimToken
	p, _, err = Build(spec, func(h string) bool { return h == "pastebin.com" })
	if err != nil {
		t.Fatal(err)
	}
	if p.SecretToken != "" {
		t.Fatal("a policy with no secret carries a token")
	}
	// A sealed policy names nothing, a token included.
	spec = secretSpec(t, Secret{ID: "npm", Placeholder: placeholder(t), Hosts: []string{"npm.corp.example"}})
	spec.SecretToken, spec.Sealed = syntheticClaimToken, true
	if p, _, err = Build(spec, nil); err != nil || p.SecretToken != "" {
		t.Fatalf("sealed: token %q err %v", p.SecretToken, err)
	}
}

func TestAPolicyTokenThatIsMalformedOrWithoutSecretsIsRefused(t *testing.T) {
	_, priv, _ := ed25519.GenerateKey(rand.Reader)
	base := func() ClaimPolicy {
		p, _, err := Build(secretSpec(t, Secret{ID: "npm", Placeholder: placeholder(t), Hosts: []string{"npm.corp.example"}}), nil)
		if err != nil {
			t.Fatal(err)
		}
		return p
	}
	for name, mutate := range map[string]func(*ClaimPolicy){
		"spaces":       func(p *ClaimPolicy) { p.SecretToken = "not a token at all" },
		"short":        func(p *ClaimPolicy) { p.SecretToken = "s.abc" },
		"no secrets":   func(p *ClaimPolicy) { p.Secrets, p.CredentialHosts, p.SecretToken = nil, nil, syntheticClaimToken },
		"quote":        func(p *ClaimPolicy) { p.SecretToken = `s.abcdefghij"x` },
		"a long value": func(p *ClaimPolicy) { p.SecretToken = SecretToken("s." + strings.Repeat("a", 600)) },
	} {
		p := base()
		mutate(&p)
		if _, err := Sign(priv, p); err == nil {
			t.Errorf("%s: a policy with that token was signed", name)
		}
	}
}

func TestTheClaimTokenNeverPrintsAndStillSigns(t *testing.T) {
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	spec := secretSpec(t, Secret{ID: "npm", Placeholder: placeholder(t), Hosts: []string{"npm.corp.example"}})
	spec.SecretToken = syntheticClaimToken
	p, _, err := Build(spec, nil)
	if err != nil {
		t.Fatal(err)
	}
	var logged bytes.Buffer
	slog.New(slog.NewJSONHandler(&logged, nil)).Info("policy", "token", p.SecretToken, "all", p)
	for _, shown := range []string{fmt.Sprint(p.SecretToken), fmt.Sprintf("%v %+v %#v %s", p.SecretToken, p, p, p.SecretToken), logged.String()} {
		if strings.Contains(shown, syntheticClaimToken) {
			t.Fatalf("the token was printed: %q", shown)
		}
	}
	signed, err := Sign(priv, p)
	if err != nil {
		t.Fatal(err)
	}
	got, err := Verify(pub, signed, time.Now())
	if err != nil || got.SecretToken != syntheticClaimToken {
		t.Fatalf("the signed policy lost the token: %v", err)
	}
	var withoutToken ClaimPolicy = p
	withoutToken.SecretToken = ""
	if raw, _ := json.Marshal(withoutToken); strings.Contains(string(raw), "secretToken") {
		t.Fatal("a policy with no token names the field: its bytes are what a cell before the field signed")
	}
}
