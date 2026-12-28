package protocol

import (
	"fmt"
	"regexp"
	"strings"
)

// The learned-login grammar, mirrored from libs/runtime/contracts/login-session.ts
// (LOGIN_PLACEHOLDER, loginScriptProblem) and environment-bindings.ts: zod
// refinements do not reach the JSON Schema the Go types come from.
var (
	loginRolePattern           = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,31}$`)
	loginPlaceholder           = regexp.MustCompile(`^\{\{kody:([a-z][a-z0-9_-]{0,31})\.(email|password)\}\}$`)
	loginPlaceholderAnywhereRE = regexp.MustCompile(`(?i)\{\{\s*kody:`)
)

// ValidLoginRole reports whether role is a well-formed role name.
func ValidLoginRole(role string) bool { return loginRolePattern.MatchString(role) }

// PlaceholderOf is the role and field a fill value names, when the value is exactly one placeholder.
func PlaceholderOf(value string) (role, field string, ok bool) {
	m := loginPlaceholder.FindStringSubmatch(value)
	if m == nil {
		return "", "", false
	}
	return m[1], m[2], true
}

// HasPlaceholderText reports placeholder-looking text anywhere in value.
func HasPlaceholderText(value string) bool { return loginPlaceholderAnywhereRE.MatchString(value) }

func loginStepSelector(s LoginStep) *string {
	switch {
	case s.Click != nil:
		return s.Click
	case len(s.Fill) > 0:
		return &s.Fill[0]
	case s.WaitFor != nil:
		return s.WaitFor
	}
	return nil
}

// LoginScriptProblem is loginScriptProblem: the first problem of a sign-in script, or "".
func LoginScriptProblem(role string, steps []LoginStep, signedIn string) string {
	if len(steps) == 0 || steps[0].Goto == nil {
		return "a sign-in starts with goto"
	}
	email, password := false, false
	for i, step := range steps {
		if sel := loginStepSelector(step); sel != nil && (BrowserSelectorProblem(*sel) || HasPlaceholderText(*sel)) {
			return fmt.Sprintf("step %d: a stable CSS selector with no placeholder", i)
		}
		switch {
		case len(step.Fill) > 0:
			if len(step.Fill) < 2 {
				return fmt.Sprintf("step %d: fill names a selector and a value", i)
			}
			if r, f, ok := PlaceholderOf(step.Fill[1]); ok {
				if r != role {
					return fmt.Sprintf("step %d: a placeholder of another role", i)
				}
				if f == "email" {
					email = true
				} else {
					password = true
				}
			} else if HasPlaceholderText(step.Fill[1]) {
				return fmt.Sprintf("step %d: a placeholder is the whole value of a fill", i)
			}
		case step.Goto != nil && HasPlaceholderText(*step.Goto):
			return fmt.Sprintf("step %d: no placeholder in a path", i)
		case step.Press != nil && HasPlaceholderText(*step.Press):
			return fmt.Sprintf("step %d: no placeholder in a key", i)
		}
	}
	if !password {
		return "a sign-in fills the password placeholder"
	}
	if !email {
		return "a sign-in fills the email placeholder"
	}
	if BrowserSelectorProblem(signedIn) || HasPlaceholderText(signedIn) {
		return "the signed-in selector is a stable CSS selector"
	}
	return ""
}

func refineSessionOpen(b *SessionOpenBody) error {
	if !ValidLoginRole(b.Request.Role) {
		return fmt.Errorf("role: a lower case role name")
	}
	if p := LoginScriptProblem(b.Request.Role, b.Request.Script.Steps, b.Request.Script.SignedIn); p != "" {
		return fmt.Errorf("script: %s", p)
	}
	return nil
}

func refineSessionResult(r SessionOpenResult) error {
	if r.Status == SessionOpenStatusOpen && (r.Code != nil || r.Step != nil) {
		return fmt.Errorf("session: an open session names no failure")
	}
	if r.Status == SessionOpenStatusFailed && (r.Code == nil || len(r.Carries) > 0) {
		return fmt.Errorf("session: a failed sign-in names its code and carries nothing")
	}
	return nil
}

// refineLoginBinding mirrors the ClaimBinding refine: a login binding names a
// role and points at the vault entry of its email (never the email) and nothing of a header; no other binding has one.
func refineLoginBinding(b ClaimAcquireBodyEnvironmentBindingsItem) error {
	login := b.Consumer == ClaimAcquireBodyEnvironmentBindingsItemConsumerLogin
	if login != (b.EmailRef != nil) || (login && (b.Header != nil || b.Scheme != nil || b.Service != nil || !ValidLoginRole(b.Name) || strings.TrimSpace(*b.EmailRef) == "")) {
		return fmt.Errorf("environmentBindings: a login binding names a role and points at the vault entry of its email, and nothing of a header")
	}
	return nil
}

// MaxLoginBindings is the most login bindings a claim carries (MAX_ENVIRONMENT_ACCOUNTS in
// libs/runtime/contracts/environment-bindings.ts): the browser runner masks 32 values at most, two per account.
const MaxLoginBindings = 8
