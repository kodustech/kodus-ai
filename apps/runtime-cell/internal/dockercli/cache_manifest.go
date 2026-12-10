package dockercli

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
)

// ErrNoCacheManifest is a registry that answered that the cache reference has no manifest.
var ErrNoCacheManifest = errors.New("dockercli: the registry holds no manifest for the cache reference")

// cacheManifestAccept is what BuildKit's registry cache export writes: an OCI index (oci-mediatypes=true), or an
// image manifest or a Docker list from an older exporter.
const cacheManifestAccept = "application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, " +
	"application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json"

// CacheManifestDigest asks the registry whether ref (host/repository:tag, a --export-cache ref) holds a manifest,
// with a HEAD request that carries the bearer token when there is one, and returns its digest. A registry that has
// none is ErrNoCacheManifest. BuildKit prints "writing cache image manifest ... done" even when its export, run with
// ignore-error, lost the layers (2026-12-02), so this is the only proof an export landed. The token is sent only to
// the ref's own host and is never part of an error; a redirect is not followed (it would carry the credential on).
func CacheManifestDigest(ctx context.Context, client *http.Client, ref string, insecure bool, token string) (string, error) {
	if !ValidCacheRef(ref) {
		return "", errors.New("dockercli: a registry cache ref is not host/repository:tag")
	}
	slash := strings.IndexByte(ref, '/')
	colon := strings.LastIndexByte(ref, ':')
	host, repo, tag := ref[:slash], ref[slash+1:colon], ref[colon+1:]
	scheme := "https"
	if insecure {
		scheme = "http"
	}
	if client == nil {
		client = &http.Client{Timeout: 20 * time.Second}
	}
	c := *client
	c.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	req, err := http.NewRequestWithContext(ctx, http.MethodHead, scheme+"://"+host+"/v2/"+repo+"/manifests/"+tag, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Accept", cacheManifestAccept)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := c.Do(req)
	if err != nil {
		// url.Error carries the URL, never the header.
		return "", fmt.Errorf("dockercli: cache manifest HEAD: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	switch resp.StatusCode {
	case http.StatusOK:
		return resp.Header.Get("Docker-Content-Digest"), nil
	case http.StatusNotFound:
		return "", ErrNoCacheManifest
	default:
		return "", fmt.Errorf("dockercli: cache manifest HEAD answered %s", resp.Status)
	}
}
