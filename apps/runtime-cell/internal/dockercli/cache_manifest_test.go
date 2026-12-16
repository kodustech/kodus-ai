package dockercli

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// The goal: the cell asks the registry for the manifest of the exact reference it exported to, with the grant's token,
// and tells a present manifest, an absent one and a registry that fails apart.
func TestCacheManifestDigestAsksTheRegistryForTheExportedRef(t *testing.T) {
	var gotPath, gotAuth, gotMethod, gotAccept string
	status := http.StatusOK
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath, gotAuth, gotMethod, gotAccept = r.URL.Path, r.Header.Get("Authorization"), r.Method, r.Header.Get("Accept")
		w.Header().Set("Docker-Content-Digest", "sha256:abc")
		w.WriteHeader(status)
	}))
	defer srv.Close()
	host := strings.TrimPrefix(srv.URL, "http://")
	ref := host + "/kodus-ci/o-a/e-b/cache:s-1"

	digest, err := CacheManifestDigest(context.Background(), nil, ref, true, "tok-canary")
	if err != nil || digest != "sha256:abc" {
		t.Fatalf("present: %q %v", digest, err)
	}
	if gotMethod != http.MethodHead || gotPath != "/v2/kodus-ci/o-a/e-b/cache/manifests/s-1" || gotAuth != "Bearer tok-canary" ||
		!strings.Contains(gotAccept, "application/vnd.oci.image.index.v1+json") {
		t.Fatalf("request: %s %s auth %q accept %q", gotMethod, gotPath, gotAuth, gotAccept)
	}

	status = http.StatusNotFound
	if _, err := CacheManifestDigest(context.Background(), nil, ref, true, ""); !errors.Is(err, ErrNoCacheManifest) {
		t.Fatalf("absent: %v", err)
	}
	status = http.StatusUnauthorized
	_, err = CacheManifestDigest(context.Background(), nil, ref, true, "tok-canary")
	if err == nil || errors.Is(err, ErrNoCacheManifest) || strings.Contains(err.Error(), "tok-canary") {
		t.Fatalf("a refusing registry: %v", err)
	}
	if _, err := CacheManifestDigest(context.Background(), nil, "not a ref", true, ""); err == nil {
		t.Fatal("a bad ref was sent")
	}
}

// The goal: a redirect never carries the credential to another host.
func TestCacheManifestDigestDoesNotFollowRedirects(t *testing.T) {
	other := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("redirect followed") }))
	defer other.Close()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, other.URL, http.StatusFound)
	}))
	defer srv.Close()
	_, err := CacheManifestDigest(context.Background(), nil, strings.TrimPrefix(srv.URL, "http://")+"/o/cache:s-1", true, "t")
	if err == nil {
		t.Fatal("a redirect counted as a manifest")
	}
}
