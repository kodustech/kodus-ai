package agent

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

// hubTarball is a repository's tarball as the hub serves it: GitHub's one
// top directory, the files under it.
func hubTarball(t *testing.T, top string, files map[string]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for path, content := range files {
		if err := tw.WriteHeader(&tar.Header{Name: top + "/" + path, Typeflag: tar.TypeReg, Mode: 0o644, Size: int64(len(content))}); err != nil {
			t.Fatal(err)
		}
		_, _ = tw.Write([]byte(content))
	}
	_ = tw.Close()
	_ = gz.Close()
	return buf.Bytes()
}

// fakeHubSource serves one tarball per repository name on the hub
// (primary or an alias) and records each open; a name in refuse fails.
type fakeHubSource struct {
	mu     sync.Mutex
	bodies map[string][]byte
	refuse map[string]bool
	opens  []string
}

func (f *fakeHubSource) Open(_ context.Context, claimID, repo string) (io.ReadCloser, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.opens = append(f.opens, claimID+"/"+repo)
	if f.refuse[repo] {
		return nil, errors.New("hubsource: the hub refused the source (403)")
	}
	body, ok := f.bodies[repo]
	if !ok {
		return nil, errors.New("hubsource: the hub refused the source (404)")
	}
	return io.NopCloser(bytes.NewReader(body)), nil
}

func (f *fakeHubSource) opened() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.opens)
}

// tokenWatch fails a test on any token the cell checks or revokes.
type tokenWatch struct {
	mu   sync.Mutex
	seen []string
}

func (w *tokenWatch) Accepts(token string) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.seen = append(w.seen, "accepts:"+token)
	return nil
}

func (w *tokenWatch) Revoke(_ context.Context, token string) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.seen = append(w.seen, "revoke:"+token)
	return nil
}

func (w *tokenWatch) calls() []string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return slices.Clone(w.seen)
}

// fromHub moves b's repositories to the hub, each with the digest of the
// tarball src serves for it (a placeholder for one src does not serve).
func fromHub(b *protocol.ClaimAcquireBody, src *fakeHubSource) {
	digest := func(repo string) (*string, *int64) {
		body := []byte("not served")
		if src != nil && src.bodies[repo] != nil {
			body = src.bodies[repo]
		}
		sum := sha256.Sum256(body)
		size := int64(len(body))
		return ptr(hex.EncodeToString(sum[:])), &size
	}
	b.RepoToken, b.RepoSource = nil, ptr(protocol.ClaimAcquireBodyRepoSourceHub)
	b.RepoSourceSha256, b.RepoSourceSize = digest("primary")
	for i := range b.Repos {
		b.Repos[i].RepoToken, b.Repos[i].RepoSource = nil, ptr(protocol.ClaimAcquireBodyRepoSourceHub)
		b.Repos[i].RepoSourceSha256, b.Repos[i].RepoSourceSize = digest(b.Repos[i].Alias)
	}
}

// The cell names hubSource only when it can download from the hub.
func TestHelloAnnouncesHubSourceOnlyWithAHubSource(t *testing.T) {
	if h := newHarness(t); slices.Contains(h.a.Hello().Features, protocol.FeatureHubSource) {
		t.Fatalf("a cell without a hub source announces hubSource: %v", h.a.Hello().Features)
	}
	h := newHarness(t, func(c *Config) { c.HubSource = &fakeHubSource{} })
	if !slices.Contains(h.a.Hello().Features, protocol.FeatureHubSource) {
		t.Fatalf("a cell with a hub source does not announce hubSource: %v", h.a.Hello().Features)
	}
}

// A claim whose code comes from the hub is downloaded from the hub as the
// claim's primary repository: no forge download, and no token is checked,
// sent or revoked anywhere.
func TestAClaimFromTheHubIsDownloadedWithoutAToken(t *testing.T) {
	src := &fakeHubSource{bodies: map[string][]byte{"primary": hubTarball(t, "o-r-0123", map[string]string{"README.md": "shop"})}}
	watch := &tokenWatch{}
	var forge []string
	h := newHarness(t, func(c *Config) {
		c.HubSource, c.Revoker = src, watch
		c.Repo = func(b protocol.ClaimAcquireBody) (string, error) {
			forge = append(forge, b.Repo.FullName)
			return "http://127.0.0.1:1/never", nil
		}
	})
	b := h.acquireBody()
	fromHub(b, src)
	if err := h.handle("claim-1", protocol.MessageTypeClaimAcquire, b); err != nil {
		t.Fatal(err)
	}
	h.conn.next(t, isReady)
	if got := src.opened(); !slices.Equal(got, []string{"claim-1/primary"}) {
		t.Fatalf("hub opens %v", got)
	}
	h.a.Wait()
	if got := watch.calls(); len(got) != 0 {
		t.Fatalf("a hub download touched a token: %v", got)
	}
}

// A workspace from the hub fetches each repository by its alias on the hub
// (the claim's own as primary) into ws/<alias>, with no token anywhere.
func TestAWorkspaceFromTheHubFetchesEveryRepositoryByAlias(t *testing.T) {
	w := newWSHarness(t)
	src := &fakeHubSource{bodies: map[string][]byte{}}
	for alias, name := range map[string]string{"primary": "r", "billing": "billing", "ledger": "ledger"} {
		files := map[string]string{"FROM_HUB": alias}
		for p, c := range shopRepos[name] {
			files[p] = c
		}
		src.bodies[alias] = hubTarball(t, "o-"+name+"-0123", files)
	}
	w.a.cfg.HubSource = src
	b := w.acquireBody()
	b.Repos = twoOtherRepos()
	fromHub(b, src)
	if err := w.handle("claim-1", protocol.MessageTypeClaimAcquire, b); err != nil {
		t.Fatal(err)
	}
	w.conn.next(t, isReady)
	if got := src.opened(); !slices.Equal(got, []string{"claim-1/primary", "claim-1/billing", "claim-1/ledger"}) {
		t.Fatalf("hub opens %v", got)
	}
	for _, alias := range []string{"r", "billing", "ledger"} {
		if _, err := os.Stat(filepath.Join(w.claimDir("claim-1"), "ws", alias, "FROM_HUB")); err != nil {
			t.Fatalf("ws/%s not from the hub: %v", alias, err)
		}
	}
	// The forge is asked for the primary's URL only, which the hub path never downloads.
	if got := w.fetchedRepos(); !slices.Equal(got, []string{"o/r@0123456"}) {
		t.Fatalf("forge sources %v", got)
	}
	w.a.Wait()
	if got := w.rev.tokens(); len(got) != 0 {
		t.Fatalf("revoked %v from a hub workspace", got)
	}
}

// A source the hub refuses blocks the claim as a platform fetch failure.
func TestAHubSourceTheHubRefusesBlocksTheClaim(t *testing.T) {
	src := &fakeHubSource{refuse: map[string]bool{"primary": true}}
	h := newHarness(t, func(c *Config) { c.HubSource = src })
	b := h.acquireBody()
	fromHub(b, src)
	if err := h.handle("claim-1", protocol.MessageTypeClaimAcquire, b); err != nil {
		t.Fatal(err)
	}
	f := h.conn.next(t, isFailed).(*protocol.ClaimFailedBody)
	if f.Kind != protocol.BlockerKindPlatform || f.Signature != "repo_fetch" {
		t.Fatalf("claim.failed %+v", f)
	}
}

// A claim from the hub on a cell with no hub source fails, never falls
// back to the forge without a token.
func TestAHubSourceOnACellWithoutOneBlocksTheClaim(t *testing.T) {
	h := newHarness(t)
	b := h.acquireBody()
	fromHub(b, nil)
	if err := h.handle("claim-1", protocol.MessageTypeClaimAcquire, b); err != nil {
		t.Fatal(err)
	}
	f := h.conn.next(t, isFailed).(*protocol.ClaimFailedBody)
	if f.Kind != protocol.BlockerKindPlatform || f.Signature != "repo_fetch" {
		t.Fatalf("claim.failed %+v", f)
	}
}

// A download from the hub that is not the tarball the worker staged (a
// digest that does not match) blocks the claim as a platform fetch failure
// and extracts nothing. Before, the cell extracted whatever the hub sent.
func TestAHubSourceThatDoesNotMatchItsDigestBlocksTheClaim(t *testing.T) {
	src := &fakeHubSource{bodies: map[string][]byte{"primary": hubTarball(t, "o-r-0123", map[string]string{"README.md": "shop"})}}
	h := newHarness(t, func(c *Config) { c.HubSource = src })
	b := h.acquireBody()
	fromHub(b, src)
	src.bodies["primary"] = hubTarball(t, "o-r-0123", map[string]string{"README.md": "swapped"})
	if err := h.handle("claim-1", protocol.MessageTypeClaimAcquire, b); err != nil {
		t.Fatal(err)
	}
	f := h.conn.next(t, isFailed).(*protocol.ClaimFailedBody)
	if f.Kind != protocol.BlockerKindPlatform || f.Signature != "repo_fetch" || !strings.Contains(f.Reason, "the hub source does not match its digest") {
		t.Fatalf("claim.failed %+v", f)
	}
	if got := src.opened(); len(got) != 1 {
		t.Fatalf("a mismatch was downloaded again: %v", got)
	}
}
