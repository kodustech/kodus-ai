package tarball

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync/atomic"
	"testing"
)

const linkSHA = "0123456789abcdef0123456789abcdef01234567"

func linkServer(t *testing.T, h http.HandlerFunc) (*httptest.Server, string) {
	t.Helper()
	srv := httptest.NewTLSServer(h)
	t.Cleanup(srv.Close)
	u, _ := url.Parse(srv.URL)
	return srv, u.Host
}

func TestDownloadLinkSendsNoCredentialAndKeepsTheArchive(t *testing.T) {
	var auth atomic.Value
	srv, host := linkServer(t, func(w http.ResponseWriter, r *http.Request) {
		auth.Store(r.Header.Get("Authorization") + "|" + r.URL.RawQuery)
		_, _ = w.Write([]byte("archive-bytes"))
	})
	link := srv.URL + "/o/r/legacy.tar.gz/" + linkSHA + "?token=SECRETLINKTOKEN"
	path, err := DownloadLink(context.Background(), LinkFetchOptions{Client: srv.Client(), URL: link, Host: host, SHA: linkSHA, WorkDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(path)
	if string(b) != "archive-bytes" {
		t.Fatalf("archive %q", b)
	}
	if got := auth.Load().(string); got != "|token=SECRETLINKTOKEN" {
		t.Fatalf("request carried %q", got)
	}
}

func TestDownloadLinkTakesTheCommitOfASHA256Repository(t *testing.T) {
	sha := strings.Repeat("0123456789abcdef", 4)
	srv, host := linkServer(t, func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("archive-bytes")) })
	get := func(claimed string) error {
		_, err := DownloadLink(context.Background(), LinkFetchOptions{Client: srv.Client(), URL: srv.URL + "/o/r/legacy.tar.gz/" + sha, Host: host, SHA: claimed, WorkDir: t.TempDir()})
		return err
	}
	if err := get(sha); err != nil {
		t.Fatal(err)
	}
	// The first 40 characters of the commit are no commit of that repository.
	if err := get(sha[:40]); !errors.Is(err, ErrLinkRefused) {
		t.Fatalf("a cut commit was not refused: %v", err)
	}
}

func TestDownloadLinkRefusesWhatIsNotTheClaimsSignedArchive(t *testing.T) {
	var calls atomic.Int32
	srv, host := linkServer(t, func(w http.ResponseWriter, _ *http.Request) { calls.Add(1) })
	other := strings.Repeat("f", 40)
	for i, link := range []string{
		strings.Replace(srv.URL, "https://", "http://", 1) + "/o/r/legacy.tar.gz/" + linkSHA,
		srv.URL + "/o/r/legacy.tar.gz/" + other,
		srv.URL + "/o/r/legacy.zip/" + linkSHA,
		srv.URL + "/o/r/x/legacy.tar.gz/" + linkSHA,
		srv.URL + "/o/r/legacy.tar.gz/" + linkSHA + "?token=a&next=b",
		srv.URL + "/o/r/legacy.tar.gz/" + linkSHA + "#f",
		strings.Replace(srv.URL, "https://", "https://u:p@", 1) + "/o/r/legacy.tar.gz/" + linkSHA,
		"https://evil.example/o/r/legacy.tar.gz/" + linkSHA,
	} {
		if _, err := DownloadLink(context.Background(), LinkFetchOptions{Client: srv.Client(), URL: link, Host: host, SHA: linkSHA, WorkDir: t.TempDir()}); !errors.Is(err, ErrLinkRefused) {
			t.Fatalf("link %d was not refused: %v", i, err)
		}
	}
	if n := calls.Load(); n != 0 {
		t.Fatalf("a refused link was requested %d times", n)
	}
}

func TestDownloadLinkFollowsNoRedirectAndNeverPutsTheURLInAnError(t *testing.T) {
	srv, host := linkServer(t, func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "legacy.tar.gz") {
			http.Redirect(w, r, "/elsewhere", http.StatusFound)
			return
		}
		t.Error("a redirect was followed")
	})
	link := srv.URL + "/o/r/legacy.tar.gz/" + linkSHA + "?token=SECRETLINKTOKEN"
	_, err := DownloadLink(context.Background(), LinkFetchOptions{Client: srv.Client(), URL: link, Host: host, SHA: linkSHA, WorkDir: t.TempDir()})
	if err == nil || !strings.Contains(err.Error(), "status 302") {
		t.Fatalf("redirect: %v", err)
	}
	srv.Close()
	_, err = DownloadLink(context.Background(), LinkFetchOptions{URL: link, Host: host, SHA: linkSHA, WorkDir: t.TempDir()})
	if err == nil || strings.Contains(err.Error(), "SECRETLINKTOKEN") || strings.Contains(err.Error(), host) && strings.Contains(err.Error(), "legacy") {
		t.Fatalf("network error carries the link: %v", err)
	}
}

func TestPrefixNamesCommit(t *testing.T) {
	for prefix, want := range map[string]bool{
		"owner-repo-0123456/":  true,
		"owner-repo-0123456":   true,
		"own-er-repo-01234567": true,
		"owner-repo-0123457":   false,
		"owner-repo-012345":    false,
		"":                     false,
	} {
		if got := PrefixNamesCommit(prefix, linkSHA); got != want {
			t.Fatalf("%q: %v", prefix, got)
		}
	}
}
