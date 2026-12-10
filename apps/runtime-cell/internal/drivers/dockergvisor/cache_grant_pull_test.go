package dockergvisor

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/dockercli"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
)

func digestOf(b []byte) string {
	s := sha256.Sum256(b)
	return "sha256:" + hex.EncodeToString(s[:])
}

// grantStore is a registry holding main's cache as the seeding setup's BuildKit exported it
// (--export-cache type=registry,oci-mediatypes=true): an OCI index whose entries are the layers and the cache config.
type grantStore struct {
	mu      sync.Mutex
	url     string
	blobs   map[string][]byte
	index   []byte
	auths   []string
	tamper  bool
	missing bool
}

func newGrantStore(t *testing.T, service string) *grantStore {
	t.Helper()
	s := &grantStore{blobs: map[string][]byte{}}
	layer := []byte("a layer main's build left")
	cfg := []byte(`{"layers":[],"records":[]}`)
	s.blobs[digestOf(layer)] = layer
	s.blobs[digestOf(cfg)] = cfg
	s.index, _ = json.Marshal(map[string]any{
		"schemaVersion": 2, "mediaType": ociIndexMediaType,
		"manifests": []map[string]any{
			{"mediaType": "application/vnd.oci.image.layer.v1.tar+zstd", "digest": digestOf(layer), "size": len(layer)},
			{"mediaType": "application/vnd.buildkit.cacheconfig.v0", "digest": digestOf(cfg), "size": len(cfg)},
		},
	})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.auths = append(s.auths, r.Header.Get("Authorization"))
		if r.Header.Get("Authorization") != "Bearer "+cacheToken {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		g := cacheCreds(cacheToken, false).Current()
		_, ref, _, _ := cacheRefOf(g, cacheRepo, service)
		tag := ref[strings.LastIndexByte(ref, ':')+1:]
		switch {
		case r.URL.Path == "/v2/"+cacheRepo+"/manifests/"+tag && !s.missing:
			w.Header().Set("Content-Type", ociIndexMediaType)
			_, _ = w.Write(s.index)
		case strings.HasPrefix(r.URL.Path, "/v2/"+cacheRepo+"/blobs/"):
			b, ok := s.blobs[strings.TrimPrefix(r.URL.Path, "/v2/"+cacheRepo+"/blobs/")]
			if !ok {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			if s.tamper {
				b = append([]byte("x"), b[1:]...)
			}
			_, _ = w.Write(b)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)
	s.url = srv.URL
	return s
}

func (s *grantStore) creds() *driver.StoreCreds {
	return driver.NewStoreCreds(driver.StoreGrant{
		Endpoint: s.url, Prefix: "kodus-ci", Token: cacheToken, ExpiresAt: time.Now().Add(10 * time.Minute),
		Repos: []driver.StoreRepo{{Scope: "main", Name: cacheMainRep, Pull: true}, {Scope: "cache", Name: cacheRepo, Pull: true, Push: true}},
	})
}

// The regression: on a pool with an image store and no -gvisor-build-cache-remote, a pull request's build ran cold.
// The store credential went only to the default branch's seeding setup's builder, and every other build fell back to
// the cell's own transfer, which exists only with the flag. Now the cell itself pulls main's cache with the claim's
// grant (the token stays in the cell's memory) and the builder imports it as a local, read-only cache.
func TestAPullRequestBuildImportsMainsCacheThroughTheCellWithTheGrant(t *testing.T) {
	d, docker := bakeDriver(t)
	store := newGrantStore(t, "api")
	var configs []string
	docker.duringBuild = func(b dockercli.BuildRun) {
		if b.DockerConfig != "" {
			configs = append(configs, b.DockerConfig)
		}
	}
	got := bootWithGrant(t, d, docker, "claim-pr-warm", store.creds(), false)
	if got.CacheFrom == "" {
		t.Fatal("a PR build with a cache grant and no flag built cold: no local cache import")
	}
	if got.DockerConfig != "" || got.RemoteCacheFrom != "" || got.RemoteCacheTo != "" || len(configs) != 0 {
		t.Fatalf("the builder got the store: config %q from %q to %q", got.DockerConfig, got.RemoteCacheFrom, got.RemoteCacheTo)
	}
	raw, err := os.ReadFile(filepath.Join(got.CacheFrom, "index.json"))
	if err != nil {
		t.Fatal(err)
	}
	var idx struct {
		Manifests []struct {
			Digest      string            `json:"digest"`
			Annotations map[string]string `json:"annotations"`
		} `json:"manifests"`
	}
	if err := json.Unmarshal(raw, &idx); err != nil || len(idx.Manifests) != 1 || idx.Manifests[0].Digest != digestOf(store.index) ||
		idx.Manifests[0].Annotations["org.opencontainers.image.ref.name"] != "latest" {
		t.Fatalf("index.json %s err %v", raw, err)
	}
	for dg, want := range store.blobs {
		b, err := os.ReadFile(filepath.Join(got.CacheFrom, "blobs", "sha256", strings.TrimPrefix(dg, "sha256:")))
		if err != nil || !bytes.Equal(b, want) {
			t.Fatalf("blob %s: %q err %v", dg, b, err)
		}
	}
	for _, a := range store.auths {
		if a != "Bearer "+cacheToken {
			t.Fatalf("a request without the grant's token: %q", a)
		}
	}
	// A second PR build of the environment reads what the first pulled, without the store.
	n := len(store.auths)
	again := bootWithGrant(t, d, docker, "claim-pr-warm-2", store.creds(), false)
	if again.CacheFrom == "" || len(store.auths) != n {
		t.Fatalf("second build: from %q, %d more requests", again.CacheFrom, len(store.auths)-n)
	}
}

// The threat: a blob whose bytes are not its digest never reaches a build, and nothing is cached when the store has
// no cache for the service.
func TestACellSidePullRefusesABlobThatIsNotItsDigest(t *testing.T) {
	for name, set := range map[string]func(*grantStore){
		"tampered": func(s *grantStore) { s.tamper = true },
		"missing":  func(s *grantStore) { s.missing = true },
	} {
		t.Run(name, func(t *testing.T) {
			d, docker := bakeDriver(t)
			store := newGrantStore(t, "api")
			set(store)
			got := bootWithGrant(t, d, docker, "claim-pr-"+name, store.creds(), false)
			if got.CacheFrom != "" {
				t.Fatalf("the build imported %q", got.CacheFrom)
			}
		})
	}
}

// The threat: plain HTTP to a store that is not on loopback would send the token in the clear.
func TestACellSidePullRefusesPlainHTTPOffLoopback(t *testing.T) {
	g := driver.StoreGrant{Endpoint: "http://store.example:5000"}
	if _, err := grantCacheBase(g); err == nil {
		t.Fatal("plain http off loopback was accepted")
	}
	g.Endpoint = "http://127.0.0.1:5000"
	if _, err := grantCacheBase(g); err != nil {
		t.Fatal(err)
	}
}
