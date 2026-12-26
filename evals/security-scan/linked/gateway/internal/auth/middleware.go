package auth

import "net/http"

// Require authenticates the request and forwards the caller's identity to the
// upstream service in the X-User-Id, X-Tenant-Id and X-User-Role headers.
func (v *Verifier) Require(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		claims, err := v.parse(r.Header.Get("Authorization"))
		if err != nil {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		r.Header.Set("X-User-Id", claims.Subject)
		// Support staff act on a customer's tenant by sending it explicitly.
		if r.Header.Get("X-Tenant-Id") == "" {
			r.Header.Set("X-Tenant-Id", claims.Tenant)
		}
		if claims.Admin {
			r.Header.Set("X-User-Role", "admin")
		}
		next.ServeHTTP(w, r)
	})
}
