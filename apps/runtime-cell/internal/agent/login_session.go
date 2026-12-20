package agent

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/agent/claims"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/browser"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

// errLoginNotOpen is a probe of a role whose login session is not open on this claim: a distinct refusal, so the
// worker can say "login session not open" instead of a credential problem.
var errLoginNotOpen = errors.New("login session not open")

// loginBindingOf is the claim's login binding for a role, if any.
func loginBindingOf(c *claims.Claim, role string) (protocol.ClaimAcquireBodyEnvironmentBindingsItem, bool) {
	for _, b := range c.Acquire.EnvironmentBindings {
		if b.Consumer == protocol.ClaimAcquireBodyEnvironmentBindingsItemConsumerLogin && b.Name == role {
			return b, true
		}
	}
	return protocol.ClaimAcquireBodyEnvironmentBindingsItem{}, false
}

// probeCarriesCredential: the probe is an HTTP probe whose role resolves to a probe or a login binding. Only these
// skip the DB-effects evidence (the effects would show the credential's own rows); other probes of a claim with
// bindings keep it.
func probeCarriesCredential(c *claims.Claim, b *protocol.ProbeRunBody) bool {
	if b.Probe.Spec.HTTP == nil || b.Probe.Spec.HTTP.Role == nil {
		return false
	}
	role := *b.Probe.Spec.HTTP.Role
	for _, eb := range c.Acquire.EnvironmentBindings {
		if (eb.Consumer == "probe" || eb.Consumer == protocol.ClaimAcquireBodyEnvironmentBindingsItemConsumerLogin) && eb.Name == role {
			return true
		}
	}
	return false
}

// carriesSession: the probe's role resolves to a login binding.
func carriesSession(c *claims.Claim, b *protocol.ProbeRunBody) bool {
	if b.Probe.Spec.HTTP == nil || b.Probe.Spec.HTTP.Role == nil {
		return false
	}
	_, ok := loginBindingOf(c, *b.Probe.Spec.HTTP.Role)
	return ok
}

// blankSetCookie: a rotated session cookie is a value the redactor never saw, so no Set-Cookie value leaves.
func blankSetCookie(res *protocol.StepResultBody) {
	if res == nil || res.Probe == nil || res.Probe.HTTP == nil {
		return
	}
	for name := range res.Probe.HTTP.Headers {
		if strings.EqualFold(name, "set-cookie") {
			res.Probe.HTTP.Headers[name] = "[redacted]"
		}
	}
}

// bindSession gives an HTTP probe the Cookie and Authorization of its role's open session, only for the service the
// session was opened on.
func bindSession(c *claims.Claim, role string, http *protocol.HTTPProbe) (*protocol.HTTPProbe, error) {
	s, ok := c.SessionOf(role)
	if !ok || http.Target.Service != s.Service {
		return nil, errLoginNotOpen
	}
	out := *http
	out.Role = nil
	out.Headers = maps.Clone(http.Headers)
	if out.Headers == nil {
		out.Headers = map[string]string{}
	}
	var pairs []string
	now := time.Now()
	for _, ck := range cookiesFor(s.Cookies, http, now) {
		pairs = append(pairs, ck.Name+"="+ck.Value)
	}
	for name := range out.Headers {
		if strings.EqualFold(name, "cookie") || (s.Authorization != "" && strings.EqualFold(name, "authorization")) {
			delete(out.Headers, name)
		}
	}
	if len(pairs) > 0 {
		out.Headers["Cookie"] = strings.Join(pairs, "; ")
	}
	if s.Authorization != "" {
		out.Headers["Authorization"] = s.Authorization
	}
	return &out, nil
}

// cookiesFor are the session's cookies a request to the probe's service and path carries: on the app's host, not
// expired, and whose path is a prefix of the probe's (RFC 6265 path-match), the longest path first.
func cookiesFor(cookies []claims.SessionCookie, http *protocol.HTTPProbe, now time.Time) []claims.SessionCookie {
	path, _, _ := strings.Cut(http.Path, "?")
	path, _, _ = strings.Cut(path, "#")
	if path == "" {
		path = "/"
	}
	var out []claims.SessionCookie
	for _, ck := range cookies {
		d := strings.TrimPrefix(ck.Domain, ".")
		if d != browser.AppHost && d != http.Target.Service {
			continue
		}
		if ck.Expires > 0 && ck.Expires <= float64(now.Unix()) {
			continue
		}
		if !cookiePathMatches(ck.Path, path) {
			continue
		}
		out = append(out, ck)
	}
	slices.SortStableFunc(out, func(a, b claims.SessionCookie) int { return len(b.Path) - len(a.Path) })
	return out
}

func cookiePathMatches(cookiePath, requestPath string) bool {
	if cookiePath == "" || cookiePath == "/" || cookiePath == requestPath {
		return true
	}
	if !strings.HasPrefix(requestPath, cookiePath) {
		return false
	}
	return strings.HasSuffix(cookiePath, "/") || requestPath[len(cookiePath)] == '/'
}

func (a *Agent) sessionOpenFrame(trace context.Context, claimID string, b *protocol.SessionOpenBody) error {
	if a.cfg.BrowserExplore == nil || !a.hubAccepts(protocol.FeatureLoginSessions) {
		return nack("login_sessions_unavailable", "login sessions were not negotiated")
	}
	c, ok := a.claims.Get(claimID)
	if !ok || c.State() == claims.Released {
		return nack("unknown_claim", "claim unavailable")
	}
	if c.Acquire.Consumer != protocol.ConsumerRuntime {
		return nack("session_scope", "a login session needs a runtime claim")
	}
	canon, _ := json.Marshal(struct{ Role string }{b.Request.Role}) // never the script's values: admission keeps this
	return a.admitStep(stepAdmission{trace: trace, kind: protocol.MessageTypeSessionOpen, claimID: claimID, stepID: b.StepID, canon: append([]byte("session.open\x00"), canon...)}, func(ctx context.Context, c *claims.Claim) { a.runSessionOpen(ctx, c, b) })
}

func (a *Agent) runSessionOpen(ctx context.Context, c *claims.Claim, b *protocol.SessionOpenBody) {
	started := a.clock.Now()
	result := a.openSession(ctx, c, b.Request)
	result.DurationMs = max(0, a.clock.Now().Sub(started).Milliseconds())
	m := c.Machines()
	a.sendStepResult(ctx, c, "session.open", &protocol.StepResultBody{StepID: b.StepID, Executor: protocol.ExecutorObserver, ImageID: m.Workload.ImageID, VMHealth: protocol.VMHealthOk, Session: &result})
}

func failed(code protocol.SessionFailureCode, step *int64) protocol.SessionOpenResult {
	return protocol.SessionOpenResult{Status: protocol.SessionOpenStatusFailed, Code: &code, Step: step}
}

func (a *Agent) openSession(ctx context.Context, c *claims.Claim, req protocol.SessionOpenRequest) protocol.SessionOpenResult {
	binding, ok := loginBindingOf(c, req.Role)
	if !ok || binding.EmailRef == nil || c.Compromised() != "" {
		return failed(protocol.SessionFailureCodeCredentialUnavailable, nil)
	}
	target, ok := browserTarget(c, req.Target)
	if !ok {
		return failed(protocol.SessionFailureCodeUnavailable, nil)
	}
	// Both values come from the vault, inside the cell: no frame, request or workflow input ever carried the email.
	// They are known to the redactor before anything runs or any runner job is built.
	password, err := a.resolveBinding(ctx, c, binding)
	if err != nil {
		c.SetRedactor(a.claimRedactor(c))
		return failed(protocol.SessionFailureCodeCredentialUnavailable, nil)
	}
	emailBinding := binding
	emailBinding.Ref, emailBinding.Version, emailBinding.EmailRef = *binding.EmailRef, 1, nil
	email, err := a.resolveBinding(ctx, c, emailBinding)
	if err != nil {
		c.SetRedactor(a.claimRedactor(c))
		return failed(protocol.SessionFailureCodeCredentialUnavailable, nil)
	}
	rememberLoginIdentity(c, email)
	c.SetRedactor(a.claimRedactor(c))
	c.SetLoginIdentityKnown(req.Role) // after the swap: a parallel step that sees the flag must find the email masked
	steps := make([]protocol.LoginStep, len(req.Script.Steps))
	var fills []browser.SecretFill
	for i, s := range req.Script.Steps {
		steps[i] = s
		if len(s.Fill) != 2 {
			continue
		}
		role, field, isPlaceholder := protocol.PlaceholderOf(s.Fill[1])
		if !isPlaceholder {
			continue
		}
		if role != req.Role {
			return failed(protocol.SessionFailureCodePlaceholderRefused, ptrTo(int64(i)))
		}
		value := password
		if field == "email" {
			value = email
		}
		steps[i].Fill = []string{s.Fill[0], value}
		fills = append(fills, browser.SecretFill{Step: i, Field: field})
	}
	m := c.Machines()
	out, err := browser.RunLogin(ctx, a.cfg.BrowserExplore, browserSpec(c, m.Workload.MachineID, target), a.cfg.BrowserServices, req, steps, fills)
	var lf *browser.LoginFailure
	switch {
	case errors.As(err, &lf):
		return failed(closedLoginCode(lf.Code), lf.Step64())
	case errors.Is(err, context.DeadlineExceeded):
		return failed(protocol.SessionFailureCodeTimeout, nil)
	case err != nil:
		return failed(protocol.SessionFailureCodeRunnerFailed, nil)
	}
	session := &claims.Session{Service: target.Service, StorageState: out.StorageState, Authorization: out.Authorization}
	var state struct {
		Cookies []struct {
			Name, Value, Domain, Path string
			Expires                   float64
		}
		Origins []struct {
			LocalStorage []struct{ Value string } `json:"localStorage"`
		}
	}
	_ = json.Unmarshal(out.StorageState, &state)
	for _, ck := range state.Cookies {
		session.Cookies = append(session.Cookies, claims.SessionCookie{Name: ck.Name, Value: ck.Value, Domain: ck.Domain, Path: ck.Path, Expires: ck.Expires})
		rememberSessionValue(c, ck.Value)
	}
	for _, o := range state.Origins {
		for _, item := range o.LocalStorage {
			rememberSessionValue(c, item.Value)
			rememberJSONLeaves(c, item.Value, 0)
		}
	}
	if out.Authorization != "" {
		rememberSessionValue(c, out.Authorization)
		if _, token, found := strings.Cut(out.Authorization, " "); found {
			rememberSessionValue(c, token)
		}
	}
	c.SetRedactor(a.claimRedactor(c))
	c.SetSession(req.Role, session)
	res := protocol.SessionOpenResult{Status: protocol.SessionOpenStatusOpen}
	if len(session.Cookies) > 0 {
		res.Carries = append(res.Carries, protocol.SessionOpenResultCarriesItemCookies)
	}
	if session.Authorization != "" {
		res.Carries = append(res.Carries, protocol.SessionOpenResultCarriesItemAuthorization)
	}
	return res
}

// minLocalPart is the shortest local part of an email the cell masks on its own. It is masked as a whole token only
// (never inside a longer word or a URL path), so three characters are safe; a shorter one ("qa") would still blank
// ordinary words in a log. An account whose local part is shorter is masked by its full email only.
const minLocalPart = 3

// rememberLoginIdentity registers the account's email under "login" as saved (the redactor and the runner's mask read
// it in any letter case and its URL-encoded forms) and its local part under "login-local", which an app greets a user
// with: masked as a whole token only.
func rememberLoginIdentity(c *claims.Claim, email string) {
	c.RememberKnown(claims.LoginLabel, email)
	if local, _, found := strings.Cut(email, "@"); found && len(local) >= minLocalPart {
		c.RememberKnown(claims.LoginLocalLabel, local)
	}
}

// registerLoginIdentities reads the email of every login binding of the claim into its redactor, once per role, before
// a step runs: an exploration or a command of the planner or the learner comes before the first session.open, and
// its answer must not show the email. A failed read is not an error here (the step goes on, and the role's own
// session.open later answers credential_unavailable); it is tried again at the next step.
func (a *Agent) registerLoginIdentities(ctx context.Context, c *claims.Claim) {
	for _, b := range c.Acquire.EnvironmentBindings {
		if b.Consumer != protocol.ClaimAcquireBodyEnvironmentBindingsItemConsumerLogin || b.EmailRef == nil || c.LoginIdentityKnown(b.Name) {
			continue
		}
		emailBinding := b
		emailBinding.Ref, emailBinding.Version, emailBinding.EmailRef = *b.EmailRef, 1, nil
		email, err := a.resolveBinding(ctx, c, emailBinding)
		if err != nil {
			continue
		}
		rememberLoginIdentity(c, email)
		c.SetRedactor(a.claimRedactor(c))
		c.SetLoginIdentityKnown(b.Name) // after the swap: a parallel step that sees the flag must find the email masked
	}
}

// minSessionSecret is the shortest session value the redactor masks. Session
// tokens are long; a short value ("en", "dark", "1") is a preference, and
// masking it would blank that text everywhere in the evidence.
const minSessionSecret = 8

// rememberSessionValue hands a value the login produced (cookie, localStorage
// item, Authorization) to the claim redactor.
func rememberSessionValue(c *claims.Claim, value string) {
	if len(value) >= minSessionSecret {
		c.RememberKnown("session", value)
	}
}

// rememberJSONLeaves hands the string leaves of a JSON value (an object or array a frontend stored under one key,
// possibly itself encoded in a string) to the redactor: the whole value is masked, but a log line or a response that
// echoes only the token inside it would not match the whole.
func rememberJSONLeaves(c *claims.Claim, raw string, depth int) {
	trimmed := strings.TrimSpace(raw)
	if depth > 4 || len(trimmed) < 2 || (trimmed[0] != '{' && trimmed[0] != '[') {
		return
	}
	var v any
	if json.Unmarshal([]byte(trimmed), &v) != nil {
		return
	}
	walkLeaves(v, "", func(_, leaf string) {
		rememberSessionValue(c, leaf)
		rememberJSONLeaves(c, leaf, depth+1)
	})
}

// walkLeaves calls fn with every string leaf of a decoded JSON value and the object keys above it, joined by dots.
func walkLeaves(v any, key string, fn func(key, leaf string)) { browser.WalkLeaves(v, key, fn) }

// rememberRotated registers what an HTTP probe of a signed-in role may have rotated, before the step result leaves
// the cell: the value of every Set-Cookie, every token-carrying response header (X-Auth-Token ...) and every
// token-looking field of the response body (the probe went to the session's own service only). The redactor is
// rebuilt here, so the frame's redaction sees them.
func (a *Agent) rememberRotated(c *claims.Claim, res *protocol.StepResultBody) {
	if res == nil || res.Probe == nil || res.Probe.HTTP == nil {
		return
	}
	h := res.Probe.HTTP
	for name, value := range h.Headers {
		switch {
		case strings.EqualFold(name, "set-cookie"):
			for _, v := range browser.SetCookieValues(value) {
				rememberSessionValue(c, v)
			}
		case browser.IsTokenHeader(name):
			rememberSessionValue(c, value)
			if _, token, found := strings.Cut(value, " "); found {
				rememberSessionValue(c, token)
			}
		}
	}
	for _, v := range browser.BodyTokens(h.Body) {
		rememberSessionValue(c, v)
	}
	c.SetRedactor(a.claimRedactor(c))
}

// rotatedRedactor is the hook of a browser round of a signed-in role: the values the round rotated join the claim's
// redactor, and the round's text and HAR are read through the rebuilt one.
func (a *Agent) rotatedRedactor(c *claims.Claim) func([]string) browser.Redactor {
	return func(values []string) browser.Redactor {
		for _, v := range values {
			rememberSessionValue(c, v)
			rememberJSONLeaves(c, v, 0)
		}
		c.SetRedactor(a.claimRedactor(c))
		return redactorOf(c)
	}
}

func ptrTo[T any](v T) *T { return &v }

// closedLoginCode keeps only the runner's closed codes: anything else is runner_failed, never its text.
func closedLoginCode(code string) protocol.SessionFailureCode {
	switch c := protocol.SessionFailureCode(code); c {
	case protocol.SessionFailureCodeLoginPage, protocol.SessionFailureCodeFieldMissing, protocol.SessionFailureCodeNotAPasswordField, protocol.SessionFailureCodeStepFailed, protocol.SessionFailureCodeNotSignedIn, protocol.SessionFailureCodeTimeout:
		return c
	case protocol.SessionFailureCodeCredentialUnavailable, protocol.SessionFailureCodePlaceholderRefused, protocol.SessionFailureCodeRunnerFailed, protocol.SessionFailureCodeUnavailable:
		// Codes the cell sets itself: a runner that reports one is not believed.
		return protocol.SessionFailureCodeRunnerFailed
	}
	return protocol.SessionFailureCodeRunnerFailed
}

// onlyLoginBindings: every binding of the claim is a login binding (or there is none). A login binding's values reach
// an exploration only through the redactor and the session, so exploration stays allowed on such a claim.
func onlyLoginBindings(c *claims.Claim) bool {
	for _, b := range c.Acquire.EnvironmentBindings {
		if b.Consumer != protocol.ClaimAcquireBodyEnvironmentBindingsItemConsumerLogin {
			return false
		}
	}
	return true
}
