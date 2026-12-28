package dockergvisor

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/drivers/dockergvisor/remotecache"
)

// The cell's own pull of main's cache with the claim's grant: a build whose builder may not hold the store credential
// (a pull request's, a PR side's setup, a bake's) still starts warm on a pool with an image store and no
// -gvisor-build-cache-remote. The default branch's seeding setup exports its cache to the grant's cache repository
// (cache_grant.go); here the cell reads that export (an OCI index of blobs, BuildKit's registry cache), checks every
// blob against its digest, and lays it out as a BuildKit local cache the builder imports read-only (pullRemote). The
// token is read from the claim's StoreCreds on each request and never leaves the cell's memory.

const (
	ociIndexMediaType    = "application/vnd.oci.image.index.v1+json"
	ociManifestMediaType = "application/vnd.oci.image.manifest.v1+json"
	// grantCacheMaxManifest bounds the index the store returns; grantCacheMaxBlobs and grantCacheMaxBytes the cache.
	grantCacheMaxManifest = 4 << 20
	grantCacheMaxBlobs    = 10000
	grantCacheMaxBytes    = 64 << 30
)

var grantDigestRE = regexp.MustCompile(`^sha256:[a-f0-9]{64}$`)

// grantCacheHTTP is the client of the cell's pull. Go drops the Authorization header on a redirect to another host,
// so a blob served from a signed URL elsewhere never sees the token.
var grantCacheHTTP = &http.Client{}

// cellGrantOf is the claim's cache grant when the cell, not the builder, uses it: a machine whose builder holds the
// credential (builderGrantOf) imports through BuildKit instead.
func (d *Driver) cellGrantOf(machine string) (*driver.StoreCreds, driver.StoreRepo, bool) {
	if _, _, builder := d.builderGrantOf(machine); builder {
		return nil, driver.StoreRepo{}, false
	}
	return d.cacheGrantOf(machine)
}

// grantCacheBase is the store's base URL; plain HTTP only to a loopback host, so the token never goes in the clear.
func grantCacheBase(g driver.StoreGrant) (*url.URL, error) {
	u, err := url.Parse(g.Endpoint)
	if err != nil || u.Host == "" || (u.Scheme != "https" && u.Scheme != "http") {
		return nil, errors.New("dockergvisor: the store endpoint is not an http(s) URL")
	}
	if u.Scheme == "http" {
		h := u.Hostname()
		if ip := net.ParseIP(h); h != "localhost" && (ip == nil || !ip.IsLoopback()) {
			return nil, errors.New("dockergvisor: plain HTTP to a store off loopback")
		}
	}
	return &url.URL{Scheme: u.Scheme, Host: u.Host}, nil
}

type grantDescriptor struct {
	MediaType string `json:"mediaType"`
	Digest    string `json:"digest"`
	Size      int64  `json:"size"`
}

// pullGrantCache writes main's cache of service, from the grant's cache repository, into dir (which must not exist)
// as a BuildKit local cache: every blob checked against its digest and size, index.json last. A store with no cache
// for the service is remotecache.ErrNotFound.
func pullGrantCache(ctx context.Context, creds *driver.StoreCreds, repo driver.StoreRepo, service, dir string) (remotecache.Stats, error) {
	var st remotecache.Stats
	g := creds.Current()
	base, err := grantCacheBase(g)
	if err != nil {
		return st, err
	}
	_, ref, _, err := cacheRefOf(g, repo.Name, service)
	if err != nil {
		return st, err
	}
	name := strings.Trim(repo.Name, "/")
	tag := ref[strings.LastIndexByte(ref, ':')+1:]
	get := func(path, accept string) (*http.Response, error) {
		u := *base
		u.Path = "/v2/" + name + path
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
		if err != nil {
			return nil, err
		}
		req.Header.Set("Authorization", "Bearer "+creds.Token())
		if accept != "" {
			req.Header.Set("Accept", accept)
		}
		return grantCacheHTTP.Do(req)
	}
	resp, err := get("/manifests/"+tag, ociIndexMediaType+", "+ociManifestMediaType)
	if err != nil {
		return st, fmt.Errorf("dockergvisor: cache manifest: %w", errors.Unwrap(err))
	}
	if resp.StatusCode == http.StatusNotFound {
		drainBody(resp)
		return st, remotecache.ErrNotFound
	}
	if resp.StatusCode != http.StatusOK {
		drainBody(resp)
		return st, fmt.Errorf("dockergvisor: cache manifest: status %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, grantCacheMaxManifest+1))
	drainBody(resp)
	if err != nil || len(body) > grantCacheMaxManifest {
		return st, errors.New("dockergvisor: cache manifest: unreadable or too large")
	}
	var m struct {
		MediaType string            `json:"mediaType"`
		Manifests []grantDescriptor `json:"manifests"`
		Config    *grantDescriptor  `json:"config"`
		Layers    []grantDescriptor `json:"layers"`
	}
	if err := json.Unmarshal(body, &m); err != nil {
		return st, errors.New("dockergvisor: cache manifest: not JSON")
	}
	var blobs []grantDescriptor
	switch m.MediaType {
	case ociIndexMediaType:
		blobs = m.Manifests
	case ociManifestMediaType:
		if m.Config == nil {
			return st, errors.New("dockergvisor: cache manifest has no config")
		}
		blobs = append([]grantDescriptor{*m.Config}, m.Layers...)
	default:
		return st, errors.New("dockergvisor: cache manifest is not an OCI index or manifest")
	}
	if len(blobs) == 0 || len(blobs) > grantCacheMaxBlobs {
		return st, errors.New("dockergvisor: cache manifest names no blob or too many")
	}
	var total int64
	for _, b := range blobs {
		if !grantDigestRE.MatchString(b.Digest) || b.Size < 0 {
			return st, errors.New("dockergvisor: cache manifest names a blob that is not sha256")
		}
		if total += b.Size; total > grantCacheMaxBytes {
			return st, errors.New("dockergvisor: the cache is too large")
		}
	}
	if err := os.Mkdir(dir, 0o700); err != nil {
		return st, err
	}
	ok := false
	defer func() {
		if !ok {
			_ = os.RemoveAll(dir)
		}
	}()
	blobDir := filepath.Join(dir, "blobs", "sha256")
	if err := os.MkdirAll(blobDir, 0o700); err != nil {
		return st, err
	}
	// Every blob is written through the root of blobDir: a name that would
	// leave it fails, whatever the grant's digests said.
	blobRoot, err := os.OpenRoot(blobDir)
	if err != nil {
		return st, err
	}
	defer func() { _ = blobRoot.Close() }()
	for _, b := range blobs {
		if err := fetchGrantBlob(get, b, blobRoot); err != nil {
			return st, err
		}
		st.Blobs++
		st.Bytes += b.Size
	}
	sum := sha256.Sum256(body)
	mdigest := "sha256:" + hex.EncodeToString(sum[:])
	if err := blobRoot.WriteFile(strings.TrimPrefix(mdigest, "sha256:"), body, 0o600); err != nil {
		return st, err
	}
	idx, err := json.Marshal(map[string]any{
		"schemaVersion": 2, "mediaType": ociIndexMediaType,
		"manifests": []map[string]any{{
			"mediaType": m.MediaType, "digest": mdigest, "size": len(body),
			// The tag BuildKit's local cache import reads by default.
			"annotations": map[string]string{"org.opencontainers.image.ref.name": "latest"},
		}},
	})
	if err != nil {
		return st, err
	}
	if err := os.WriteFile(filepath.Join(dir, "oci-layout"), []byte(`{"imageLayoutVersion":"1.0.0"}`), 0o600); err != nil {
		return st, err
	}
	if err := os.WriteFile(filepath.Join(dir, "index.json"), idx, 0o600); err != nil {
		return st, err
	}
	ok = true
	return st, nil
}

// fetchGrantBlob writes one blob, refused unless its bytes are its size and its digest.
func fetchGrantBlob(get func(path, accept string) (*http.Response, error), b grantDescriptor, blobRoot *os.Root) error {
	resp, err := get("/blobs/"+b.Digest, "")
	if err != nil {
		return fmt.Errorf("dockergvisor: cache blob: %w", errors.Unwrap(err))
	}
	defer drainBody(resp)
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("dockergvisor: cache blob: status %d", resp.StatusCode)
	}
	f, err := blobRoot.OpenFile(strings.TrimPrefix(b.Digest, "sha256:"), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(f, h), io.LimitReader(resp.Body, b.Size+1))
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return fmt.Errorf("dockergvisor: cache blob: %w", err)
	}
	if n != b.Size || "sha256:"+hex.EncodeToString(h.Sum(nil)) != b.Digest {
		return errors.New("dockergvisor: a cache blob is not its digest")
	}
	return nil
}

func drainBody(resp *http.Response) {
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
	_ = resp.Body.Close()
}
