package auth

import "net/http"

var identityHeaders = []string{"X-User-Id", "X-Tenant-Id", "X-User-Role"}

// Require authenticates the request and forwards the caller's identity to the
// upstream service in the X-User-Id, X-Tenant-Id and X-User-Role headers.
func (v *Verifier) Require(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		claims, err := v.parse(r.Header.Get("Authorization"))
		if err != nil {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		// Identity comes from the token only: whatever the client sent in
		// these headers is dropped.
		for _, h := range identityHeaders {
			r.Header.Del(h)
		}
		role := "member"
		if claims.Admin {
			role = "admin"
		}
		r.Header.Set("X-User-Id", claims.Subject)
		r.Header.Set("X-Tenant-Id", claims.Tenant)
		r.Header.Set("X-User-Role", role)
		next.ServeHTTP(w, r)
	})
}
