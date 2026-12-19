package browser

import (
	"encoding/base64"
	"encoding/json"
	"regexp"
	"strings"
)

// MinSessionValue is the shortest session value the cell masks: session tokens are long, and a short value ("en",
// "dark", "1") is a preference that masking would blank everywhere in the evidence.
const MinSessionValue = 8

var (
	// TokenKey is a response field that holds a session token: its name says so.
	TokenKey = regexp.MustCompile(`(?i)token|jwt|session|secret|bearer|csrf|xsrf|api[_-]?key|apikey|access|refresh|credential|(^|\.)sid$|(^|\.)auth`)
	// tokenHeader is a response header that carries one (X-Auth-Token, X-Csrf, X-Api-Key ...).
	tokenHeader = regexp.MustCompile(`(?i)token|auth|session|csrf|xsrf|api[_-]?key|apikey|jwt|secret|credential`)
	// tokenField is the same as TokenKey, read as text when a truncated body no longer parses.
	tokenField = regexp.MustCompile(`(?i)"[a-z_]*(?:token|jwt|session|secret|bearer|csrf|xsrf|api_?key|access|refresh)[a-z_]*"\s*:\s*"([^"\\]+)"`)
	// setCookieJoin: a Set-Cookie header the HTTP client joined splits at ", name=" (an Expires date's comma is followed by a digit and a space).
	setCookieJoin = regexp.MustCompile(`,\s*[^;,=\s]+=`)
)

// IsTokenHeader says whether a response header's value is a session credential the app may rotate.
func IsTokenHeader(name string) bool {
	return tokenHeader.MatchString(name) && !strings.EqualFold(name, "cookie") && !strings.EqualFold(name, "set-cookie")
}

// SetCookieValues are the cookie values of a (possibly joined, possibly newline-separated) Set-Cookie header.
func SetCookieValues(header string) []string {
	var out []string
	for _, line := range strings.Split(header, "\n") {
		cuts := setCookieJoin.FindAllStringIndex(line, -1)
		start := 0
		for _, cut := range append(cuts, []int{len(line), len(line)}) {
			pair, _, _ := strings.Cut(strings.TrimLeft(line[start:cut[0]], ", "), ";")
			if _, v, ok := strings.Cut(pair, "="); ok {
				out = append(out, strings.Trim(v, `"`))
			}
			start = cut[0]
		}
	}
	return out
}

// WalkLeaves calls fn with every string leaf of a decoded JSON value and the object keys above it, joined by dots.
func WalkLeaves(v any, key string, fn func(key, leaf string)) {
	switch t := v.(type) {
	case string:
		fn(key, t)
	case []any:
		for _, e := range t {
			WalkLeaves(e, key, fn)
		}
	case map[string]any:
		for k, e := range t {
			WalkLeaves(e, strings.TrimPrefix(key+"."+k, "."), fn)
		}
	}
}

// BodyTokens are the token-looking values of a response body: the string leaves under a token-like key of a JSON
// body, or the quoted values of such fields when a truncated body no longer parses. A "Bearer x" value gives x too.
func BodyTokens(body string) []string {
	var out []string
	add := func(v string) {
		out = append(out, v)
		if _, token, found := strings.Cut(v, " "); found {
			out = append(out, token)
		}
	}
	var doc any
	if json.Unmarshal([]byte(body), &doc) == nil {
		WalkLeaves(doc, "", func(key, leaf string) {
			if TokenKey.MatchString(key) {
				add(leaf)
			}
		})
		return out
	}
	for _, m := range tokenField.FindAllStringSubmatch(body, -1) {
		add(m[1])
	}
	return out
}

// RotatedValues are the session credentials a recorded round of a signed-in role may have rotated, read from its
// HAR (response headers that carry a token, Set-Cookie values the runner did not blank, token fields of the embedded
// response bodies) and from the storage state the context ended with (cookies, localStorage values). They are
// registered with the claim's redactor before anything of the round leaves the cell.
func RotatedValues(har []byte, sessionEnd json.RawMessage) []string {
	var out []string
	var doc struct {
		Log struct {
			Entries []struct {
				Response struct {
					Headers []struct{ Name, Value string } `json:"headers"`
					Content struct {
						Text     string `json:"text"`
						Encoding string `json:"encoding"`
					} `json:"content"`
				} `json:"response"`
			} `json:"entries"`
		} `json:"log"`
	}
	if json.Unmarshal(har, &doc) == nil {
		for _, e := range doc.Log.Entries {
			for _, h := range e.Response.Headers {
				switch {
				case strings.EqualFold(h.Name, "set-cookie"):
					out = append(out, SetCookieValues(h.Value)...)
				case IsTokenHeader(h.Name):
					out = append(out, h.Value)
					if _, token, found := strings.Cut(h.Value, " "); found {
						out = append(out, token)
					}
				}
			}
			text := e.Response.Content.Text
			if e.Response.Content.Encoding == "base64" {
				if b, err := base64.StdEncoding.DecodeString(text); err == nil {
					text = string(b)
				}
			}
			out = append(out, BodyTokens(text)...)
		}
	}
	var state struct {
		Cookies []struct{ Value string } `json:"cookies"`
		Origins []struct {
			LocalStorage []struct{ Value string } `json:"localStorage"`
		} `json:"origins"`
	}
	if len(sessionEnd) > 0 && json.Unmarshal(sessionEnd, &state) == nil {
		for _, ck := range state.Cookies {
			out = append(out, ck.Value)
		}
		for _, o := range state.Origins {
			for _, item := range o.LocalStorage {
				out = append(out, item.Value)
			}
		}
	}
	kept := out[:0]
	for _, v := range out {
		if len(v) >= MinSessionValue {
			kept = append(kept, v)
		}
	}
	return kept
}
