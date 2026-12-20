package claims

import (
	"slices"
	"strings"
)

// KnownOf lists the values remembered under label (RememberKnown). The list is never logged.
func (c *Claim) KnownOf(label string) []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.knownOfLocked(label)
}

func (c *Claim) knownOfLocked(label string) []string {
	var out []string
	for k, v := range c.knownValues {
		if strings.HasPrefix(k, label+"\x00") {
			out = append(out, v)
		}
	}
	return out
}

// PrivacyMask is the list the browser runner hides in every recorded page: the open accounts' emails and local parts,
// each once. The runner reads it in any letter case, so two spellings of one value are one entry (the runner caps the
// list). Sorted, so a job is the same bytes each time. The runner tells an email (it has an "@") from a local part
// (masked as a whole token in text and display attributes only). Never logged.
//
// Every opened account's values go to every round, role or not: a round's page may show any account's email, and
// masking fewer would leave it readable in the recording. The residual (a page that probes the mask with an email it
// guesses) is in docs/runtime/environment-login.md.
func (c *Claim) PrivacyMask() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	seen := map[string]bool{}
	var out []string
	for _, v := range append(c.knownOfLocked(LoginLabel), c.knownOfLocked(LoginLocalLabel)...) {
		if key := strings.ToLower(v); !seen[key] {
			seen[key] = true
			out = append(out, v)
		}
	}
	slices.SortFunc(out, func(a, b string) int { return strings.Compare(strings.ToLower(a), strings.ToLower(b)) })
	return out
}

// LoginIdentityKnown reports whether the account of role has its email in the redactor.
func (c *Claim) LoginIdentityKnown(role string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.loginIdentities[role]
}

// SetLoginIdentityKnown notes that the account of role has its email in the redactor.
func (c *Claim) SetLoginIdentityKnown(role string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.loginIdentities == nil {
		c.loginIdentities = map[string]bool{}
	}
	c.loginIdentities[role] = true
}
