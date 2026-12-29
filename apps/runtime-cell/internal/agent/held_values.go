package agent

import (
	"encoding/json"
	"errors"
	"maps"
	"regexp"
	"strings"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/agent/claims"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/redact"
)

// Held values (probe.run hold, feature heldValues). A setup request signs up or signs in on the app, and the probe after
// it sends the token it answered. The redaction masks that token before the result leaves the cell (S-51), so the worker
// can only learn that it exists: the cell keeps the value on the claim and writes it into the later request itself.

// errHeldMissing is a probe that needs a value this claim does not hold (never captured, dropped by a reset, or another
// service's): it is not sent, so the app never sees a literal {{name}} and a value never reaches a service that did not
// issue it.
var errHeldMissing = errors.New("a value the probe needs is not held on this claim")

var heldPlaceholder = regexp.MustCompile(`\{\{([a-z][a-z0-9_]{0,31})\}\}`)

// heldPath is the path rule of an http probe (servicePath in probe.schema.ts), checked again once a value is written in.
var heldPath = regexp.MustCompile(`^/([^/\\][^\\]*)?$`)

const (
	maxFilledPath   = 2_048
	maxFilledHeader = 8_192
	maxFilledBody   = 65_536
)

// heldAllowed refuses a hold on anything but an http probe.
func heldAllowed(b *protocol.ProbeRunBody) error {
	if b.Hold != nil && b.Probe.Spec.HTTP == nil {
		return nack("invalid_body", "hold: only an http probe captures or is filled")
	}
	return nil
}

// holdCaptured keeps the captured values the redaction would mask and names them in the result. A value that leaves the
// cell as it is (an id) is not kept and not registered: masking "1" would blank it in every answer of the claim, and the
// worker reads it from the body. epoch is the machine state the probe started on: a reset since then drops the value, masked all
// the same.
func (a *Agent) holdCaptured(c *claims.Claim, epoch int, b *protocol.ProbeRunBody, res *protocol.StepResultBody) {
	res.Held = nil // the cell's word, never the observer's
	if b.Hold == nil || len(b.Hold.Capture) == 0 || b.Probe.Spec.HTTP == nil || !a.hubAccepts(protocol.FeatureHeldValues) {
		return
	}
	if res.Probe == nil || res.Probe.HTTP == nil || res.Probe.HTTP.Status < 200 || res.Probe.HTTP.Status > 299 {
		return
	}
	raw := answerOf(res.Probe.HTTP.Body)
	// The whole body, as the frame will carry it: a rule may match on the key beside the value.
	clean, _ := redactorOf(c).String(res.Probe.HTTP.Body)
	masked := answerOf(clean)
	derived := probeCarriesCredential(c, b)
	registered := false
	for _, capture := range b.Hold.Capture {
		value, ok := textAt(raw, capture.Path)
		if !ok || value == "" || len(value) > protocol.MaxHeldValueBytes || strings.ContainsAny(value, "\r\n\x00") {
			continue
		}
		if shown, ok := textAt(masked, capture.Path); ok && shown == value {
			continue
		}
		_, token, schemed := strings.Cut(value, " ")
		if len(value) < minSessionSecret || (schemed && len(token) < minSessionSecret) {
			// Too short to mask wherever it shows (minSessionSecret), so it is not kept: the worker reads it as masked and says so.
			c.Log.Warn("probe.hold.refused", "step", b.StepID, "name", capture.Name, "reason", "too_short", "min", minSessionSecret)
			continue
		}
		rememberSessionValue(c, value)
		registered = true
		if schemed {
			rememberSessionValue(c, token)
		}
		if c.Hold(epoch, b.StepID, capture.Name, claims.HeldValue{Service: b.Probe.Spec.HTTP.Target.Service, Value: value, Derived: derived}) {
			res.Held = append(res.Held, capture.Name)
		}
	}
	if registered {
		c.SetRedactor(a.claimRedactor(c))
	}
}

// heldFills are the held values the probe asks to be filled with.
func heldFills(b *protocol.ProbeRunBody) []protocol.ProbeRunBodyHoldFillItem {
	if b.Hold == nil {
		return nil
	}
	return b.Hold.Fill
}

// fillHeld writes the held values into a copy of the request, so the body the step keeps never carries one.
func fillHeld(c *claims.Claim, body *protocol.ProbeRunBody) error {
	if len(heldFills(body)) == 0 {
		return nil
	}
	http := body.Probe.Spec.HTTP
	if http == nil {
		return errHeldMissing
	}
	values := map[string]string{}
	for _, f := range body.Hold.Fill {
		h, ok := c.HeldOf(f.From, f.Name)
		if !ok || h.Service != http.Target.Service {
			return errHeldMissing
		}
		values[f.Name] = h.Value
	}
	// One pass over the request as the worker wrote it: a value that itself reads {{other}} is never expanded.
	fill := func(text string, encode func(string) string) string {
		return heldPlaceholder.ReplaceAllStringFunc(text, func(m string) string {
			if v, ok := values[m[2:len(m)-2]]; ok {
				return encode(v)
			}
			return m
		})
	}
	plain := func(v string) string { return v }
	out := *http
	out.Path = fill(http.Path, redact.EncodeURIComponent)
	if len(out.Path) > maxFilledPath || !heldPath.MatchString(out.Path) {
		return errHeldMissing
	}
	if http.Body != nil {
		text := fill(*http.Body, plain)
		if len(text) > maxFilledBody {
			return errHeldMissing
		}
		out.Body = &text
	}
	out.Headers = maps.Clone(http.Headers)
	for name, value := range out.Headers {
		text := fill(value, plain)
		if len(text) > maxFilledHeader {
			return errHeldMissing
		}
		out.Headers[name] = text
	}
	body.Probe.Spec.HTTP = &out
	return nil
}

// answerOf is what a capture's path reads: the JSON answer, else the text itself (a route that answers a bare token), which
// only the empty path reaches. A page is never a value. The worker reads it the same way (probe-given.ts bareText).
func answerOf(body string) any {
	if v, ok := decodeBody(body); ok {
		return v
	}
	if text := strings.TrimSpace(body); !strings.HasPrefix(text, "<") {
		return text
	}
	return nil
}

func decodeBody(body string) (any, bool) {
	d := json.NewDecoder(strings.NewReader(body))
	d.UseNumber()
	var v any
	if err := d.Decode(&v); err != nil || d.More() {
		return nil, false
	}
	return v, true
}

// textAt is the string or number a parsed path leads to.
func textAt(root any, path []protocol.ProbeRunBodyHoldCaptureItemPathItem) (string, bool) {
	at := root
	for _, s := range path {
		switch v := at.(type) {
		case map[string]any:
			if s.Key == nil || s.Index != nil {
				return "", false
			}
			next, ok := v[*s.Key]
			if !ok {
				return "", false
			}
			at = next
		case []any:
			if s.Index == nil || s.Key != nil || *s.Index < 0 || *s.Index >= int64(len(v)) {
				return "", false
			}
			at = v[*s.Index]
		default:
			return "", false
		}
	}
	switch v := at.(type) {
	case string:
		return v, true
	case json.Number:
		return v.String(), true
	}
	return "", false
}
