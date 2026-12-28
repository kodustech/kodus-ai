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
	// tokenLeaf is a JSON key that names a session token. It is read on the leaf's own key only: a parent's name
	// ("sessions", "teamAccess", "author") says nothing about a device, a path or a name below it. A key that ends in an
	// auth or access key or code (auth_key, accessKey, authCode) is one; "author" and "accessLevel" are not.
	tokenLeaf = regexp.MustCompile(`(?i)token|jwt|session|secret|bearer|csrf|xsrf|api[_-]?key|apikey|credential|(auth|access)[_-]?(key|code)$|^(sid|auth|authorization|access|refresh)$`)
	// genericLeaf is a key that holds a token only when its parent names one ({"session":{"id":"..."}}, {"token":{"hash":"..."}}).
	genericLeaf = regexp.MustCompile(`(?i)^(id|value|key|code|hash|cookie)$`)
	// jwtLike is a JSON Web Token, whatever key holds it.
	jwtLike = regexp.MustCompile(`^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$`)
	// tokenHeader is a response header that carries one (X-Auth-Token, X-Csrf, X-Api-Key ...).
	tokenHeader = regexp.MustCompile(`(?i)token|auth|session|csrf|xsrf|api[_-]?key|apikey|jwt|secret|credential`)
	// tokenField is a token field read as text when a truncated body no longer parses.
	tokenField = regexp.MustCompile(`(?i)"((?:[a-z_]*(?:token|jwt|session|secret|bearer|csrf|xsrf|api_?key)[a-z_]*)|[a-z_]*(?:auth|access)_?(?:key|code)|access|refresh|auth|sid)"\s*:\s*"([^"\\]+)"`)
	// setCookieJoin: a Set-Cookie header the HTTP client joined splits at ", name=" (an Expires date's comma is followed by a digit and a space).
	setCookieJoin = regexp.MustCompile(`,\s*[^;,=\s]+=`)
)

// IsTokenPath says whether the leaf at a dotted JSON key path holds a session token: its own key names one, or it is
// an id or a value right under a key that does.
func IsTokenPath(path string) bool {
	parts := strings.Split(path, ".")
	leaf := parts[len(parts)-1]
	if tokenLeaf.MatchString(leaf) {
		return true
	}
	return len(parts) > 1 && genericLeaf.MatchString(leaf) && tokenLeaf.MatchString(parts[len(parts)-2])
}

// tokenLeaves calls fn with the token leaves of a decoded JSON value below path; a leaf that is itself JSON (a
// frontend's persisted state stored as a string) is read the same way below its key.
func tokenLeaves(v any, path string, depth int, fn func(string)) {
	WalkLeaves(v, path, func(key, leaf string) {
		if IsTokenPath(key) || jwtLike.MatchString(leaf) {
			fn(leaf)
		}
		if inner, ok := jsonValue(leaf); ok && depth < 4 {
			tokenLeaves(inner, key, depth+1, fn)
		}
	})
}

func jsonValue(raw string) (any, bool) {
	trimmed := strings.TrimSpace(raw)
	if len(trimmed) < 2 || (trimmed[0] != '{' && trimmed[0] != '[') {
		return nil, false
	}
	var v any
	return v, json.Unmarshal([]byte(trimmed), &v) == nil
}

// StorageTokens are the session values of one stored item (localStorage, an IndexedDB record): the whole value when its
// name names a token or it is a JWT, and the token leaves of a JSON value below that name. A signed-in user's profile
// a frontend persists ({"user":{"name":...}}) is never a token: masking it would hide a change to it on both sides.
func StorageTokens(name, value string) []string {
	var out []string
	if IsTokenPath(name) || jwtLike.MatchString(value) {
		out = append(out, value)
	}
	if v, ok := jsonValue(value); ok {
		tokenLeaves(v, name, 0, func(leaf string) { out = append(out, leaf) })
	}
	return out
}

// storageState is what the cell reads of a Playwright storage state: cookies, localStorage, and IndexedDB records
// (storageState({indexedDB: true}), where Firebase Auth keeps its signed-in user).
type storageState struct {
	Cookies []struct{ Value string } `json:"cookies"`
	Origins []struct {
		LocalStorage []struct{ Name, Value string } `json:"localStorage"`
		IndexedDB    []struct {
			Stores []struct {
				Name    string `json:"name"`
				Records []struct {
					Value json.RawMessage `json:"value"`
				} `json:"records"`
			} `json:"stores"`
		} `json:"indexedDB"`
	} `json:"origins"`
}

// StorageStateTokens are the session values of a storage state: every cookie value, and the tokens of its localStorage
// items and IndexedDB records (StoredTokens).
func StorageStateTokens(raw json.RawMessage) []string {
	var state storageState
	if len(raw) == 0 || json.Unmarshal(raw, &state) != nil {
		return nil
	}
	var out []string
	for _, ck := range state.Cookies {
		out = append(out, ck.Value)
	}
	return append(out, state.storedTokens()...)
}

// StoredTokens are the tokens of a storage state's localStorage items and IndexedDB records (StorageTokens), its
// cookies left out.
func StoredTokens(raw json.RawMessage) []string {
	var state storageState
	if len(raw) == 0 || json.Unmarshal(raw, &state) != nil {
		return nil
	}
	return state.storedTokens()
}

func (state storageState) storedTokens() []string {
	var out []string
	for _, o := range state.Origins {
		for _, item := range o.LocalStorage {
			out = append(out, StorageTokens(item.Name, item.Value)...)
		}
		for _, db := range o.IndexedDB {
			for _, store := range db.Stores {
				for _, r := range store.Records {
					var v any
					if json.Unmarshal(r.Value, &v) != nil {
						continue
					}
					if text, ok := v.(string); ok {
						out = append(out, StorageTokens(store.Name, text)...)
						continue
					}
					tokenLeaves(v, store.Name, 0, func(leaf string) { out = append(out, leaf) })
				}
			}
		}
	}
	return out
}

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
		tokenLeaves(doc, "", 0, add)
		return out
	}
	for _, m := range tokenField.FindAllStringSubmatch(body, -1) {
		add(m[2])
	}
	return out
}

// RotatedValues are the session credentials a recorded round of a signed-in role may have rotated, read from its
// HAR (response headers that carry a token, Set-Cookie values the runner did not blank, token fields of the embedded
// response bodies) and from the storage state the context ended with (cookies, localStorage and IndexedDB tokens). They are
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
	out = append(out, StorageStateTokens(sessionEnd)...)
	kept := out[:0]
	for _, v := range out {
		if len(v) >= MinSessionValue {
			kept = append(kept, v)
		}
	}
	return kept
}
