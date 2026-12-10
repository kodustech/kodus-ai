package agent

import (
	"context"
	"crypto/tls"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

// fakeCodeload answers codeload.github.com from a local TLS server: the
// claim's link downloads reach it through linkClient and nowhere else.
type fakeCodeload struct {
	mu       sync.Mutex
	requests []string
	auth     []string
}

func serveCodeload(t *testing.T, bodies map[string][]byte) *fakeCodeload {
	t.Helper()
	f := &fakeCodeload{}
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		f.requests = append(f.requests, r.Host+r.URL.Path)
		f.auth = append(f.auth, r.Header.Get("Authorization"))
		f.mu.Unlock()
		body, ok := bodies[r.URL.Path]
		if !ok || r.URL.Query().Get("token") != "LINKTOKEN" {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write(body)
	}))
	t.Cleanup(srv.Close)
	addr := srv.Listener.Addr().String()
	tr := srv.Client().Transport.(*http.Transport).Clone()
	tr.DialContext = func(ctx context.Context, network, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, addr)
	}
	tr.TLSClientConfig = &tls.Config{InsecureSkipVerify: true} //nolint:gosec // a local test server stands in for codeload
	prev := linkClient
	linkClient = &http.Client{Transport: tr}
	t.Cleanup(func() { linkClient = prev })
	return f
}

func (f *fakeCodeload) seen() ([]string, []string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.requests), slices.Clone(f.auth)
}

func codeloadURL(repo, sha string) string {
	return "https://" + protocol.SourceLinkHost + "/" + repo + "/legacy.tar.gz/" + sha + "?token=LINKTOKEN"
}

// A claim whose code comes from the forge's signed link is downloaded from
// that link with no credential: no hub, no token checked or revoked, and the
// forge's API URL is never downloaded.
func TestAClaimFromALinkIsDownloadedFromTheForgeWithoutAToken(t *testing.T) {
	cl := serveCodeload(t, map[string][]byte{"/o/r/legacy.tar.gz/" + testSHA: hubTarball(t, "o-r-"+testSHA[:7], map[string]string{"README.md": "shop"})})
	hub := &fakeHubSource{}
	watch := &tokenWatch{}
	h := newHarness(t, func(c *Config) { c.HubSource, c.Revoker = hub, watch })
	b := h.acquireBody()
	b.RepoToken, b.RepoSource, b.RepoSourceURL = nil, ptr(protocol.ClaimAcquireBodyRepoSourceLink), ptr(codeloadURL("o/r", testSHA))
	if err := h.handle("claim-1", protocol.MessageTypeClaimAcquire, b); err != nil {
		t.Fatal(err)
	}
	h.conn.next(t, isReady)
	h.a.Wait()
	reqs, auth := cl.seen()
	if !slices.Equal(reqs, []string{protocol.SourceLinkHost + "/o/r/legacy.tar.gz/" + testSHA}) || !slices.Equal(auth, []string{""}) {
		t.Fatalf("codeload saw %v with Authorization %q", reqs, auth)
	}
	if got := hub.opened(); len(got) != 0 {
		t.Fatalf("a link claim opened the hub: %v", got)
	}
	if got := watch.calls(); len(got) != 0 {
		t.Fatalf("a link download touched a token: %v", got)
	}
}

// An archive whose top directory names another commit is refused, and the
// blocker never carries the link.
func TestALinkArchiveOfAnotherCommitBlocksTheClaim(t *testing.T) {
	serveCodeload(t, map[string][]byte{"/o/r/legacy.tar.gz/" + testSHA: hubTarball(t, "o-r-fffffff", map[string]string{"README.md": "shop"})})
	h := newHarness(t)
	b := h.acquireBody()
	b.RepoToken, b.RepoSource, b.RepoSourceURL = nil, ptr(protocol.ClaimAcquireBodyRepoSourceLink), ptr(codeloadURL("o/r", testSHA))
	if err := h.handle("claim-1", protocol.MessageTypeClaimAcquire, b); err != nil {
		t.Fatal(err)
	}
	f := h.conn.next(t, isFailed).(*protocol.ClaimFailedBody)
	if f.Kind != protocol.BlockerKindPlatform || f.Signature != "repo_fetch" {
		t.Fatalf("claim.failed %+v", f)
	}
	if text := fmt.Sprintf("%+v", f); strings.Contains(text, "LINKTOKEN") || strings.Contains(text, protocol.SourceLinkHost) {
		t.Fatalf("claim.failed carries the link: %s", text)
	}
	h.a.Wait()
	// The download's file is gone with the preparation.
	left, _ := filepath.Glob(filepath.Join(h.a.cfg.WorkDir, "link-*"))
	if len(left) != 0 {
		t.Fatalf("link downloads left behind: %v", left)
	}
}
