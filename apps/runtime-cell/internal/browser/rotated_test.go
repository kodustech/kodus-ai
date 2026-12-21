package browser

import (
	"encoding/json"
	"slices"
	"testing"
)

// A body's token fields are learned; a device, a place, an author's name or a path under a key that only resembles a
// token's ("sessions", "author", "teamAccess") is not: masking it would hide a change to it on both sides.
func TestBodyTokensReadTheLeafKeyNotItsParents(t *testing.T) {
	body := `{"sessions":[{"device":"Chrome on macOS","location":"Sao Paulo, Brazil","id":"session-row-id-0001"}],` +
		`"items":[{"author":{"name":"Maria Silva"}}],` +
		`"data":{"accessLevel":"ADMINISTRATOR","teamAccess":[{"path":"/settings/git"}]},` +
		`"auth":{"accessToken":"synthetic-access-0001","refresh":"synthetic-refresh-0001"},"access":"synthetic-simplejwt-0001",` +
		`"session":{"id":"synthetic-session-id-0001"},"profile":{"avatar":"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl"}}`
	got := BodyTokens(body)
	for _, want := range []string{"synthetic-access-0001", "synthetic-refresh-0001", "synthetic-simplejwt-0001", "synthetic-session-id-0001", "session-row-id-0001", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl"} {
		if !slices.Contains(got, want) {
			t.Fatalf("%q not learned: %v", want, got)
		}
	}
	for _, plain := range []string{"Chrome on macOS", "Sao Paulo, Brazil", "Maria Silva", "/settings/git", "ADMINISTRATOR"} {
		if slices.Contains(got, plain) {
			t.Fatalf("%q learned as a token: %v", plain, got)
		}
	}
}

// localStorage: a token item is learned whole, a persisted store gives only its token leaves (also inside a JSON
// string), and the signed-in user's profile beside them stays readable. IndexedDB records (Firebase Auth) are read too.
func TestStorageStateTokensSkipTheProfileAFrontendPersists(t *testing.T) {
	root, _ := json.Marshal(map[string]string{"auth": `{"token":"synthetic-persisted-0001"}`, "user": `{"name":"Maria Silva","createdAt":"2026-01-01T00:00:00Z"}`})
	state, _ := json.Marshal(map[string]any{
		"cookies": []map[string]any{{"name": "sid", "value": "synthetic-cookie-0001"}},
		"origins": []map[string]any{{
			"origin": "http://app.kody.internal",
			"localStorage": []map[string]string{
				{"name": "token", "value": "synthetic-plain-token-0001"},
				{"name": "user", "value": `{"name":"Maria Silva","org":"Acme Corporation","plan":"enterprise-annual"}`},
				{"name": "persist:root", "value": string(root)},
			},
			"indexedDB": []map[string]any{{"name": "firebaseLocalStorageDb", "version": 1, "stores": []map[string]any{{
				"name": "firebaseLocalStorage",
				"records": []map[string]any{{"key": "firebase:authUser:x:[DEFAULT]", "value": map[string]any{
					"fbase_key": "firebase:authUser:x:[DEFAULT]",
					"value":     map[string]any{"displayName": "Maria Silva", "stsTokenManager": map[string]any{"accessToken": "synthetic-firebase-access-0001", "refreshToken": "synthetic-firebase-refresh-0001"}},
				}}},
			}}}},
		}},
	})
	got := StorageStateTokens(state)
	for _, want := range []string{"synthetic-cookie-0001", "synthetic-plain-token-0001", "synthetic-persisted-0001", "synthetic-firebase-access-0001", "synthetic-firebase-refresh-0001"} {
		if !slices.Contains(got, want) {
			t.Fatalf("%q not learned: %v", want, got)
		}
	}
	for _, plain := range []string{"Maria Silva", "Acme Corporation", "enterprise-annual", "2026-01-01T00:00:00Z"} {
		if slices.Contains(got, plain) {
			t.Fatalf("%q learned as a token: %v", plain, got)
		}
	}
}
