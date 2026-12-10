package gitsource

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

const sha = "0123456789abcdef0123456789abcdef01234567"

func repo(fullName string) protocol.RepoRef {
	return protocol.RepoRef{Provider: protocol.GitProviderGithub, FullName: fullName, APIBase: "https://api.github.com"}
}

func TestTarballURLFromValidatedParts(t *testing.T) {
	g := GitHub{APIBase: "https://api.github.com/"}
	got, err := g.TarballURL(repo("kodus/kodus-ai"), sha)
	if err != nil || got != "https://api.github.com/repos/kodus/kodus-ai/tarball/"+sha {
		t.Fatalf("%q %v", got, err)
	}
}

// M5: the schema lets ".." segments through; the URL must not walk the API.
func TestTarballURLRefusesPathsOutsideTheRepo(t *testing.T) {
	g := GitHub{APIBase: "https://api.github.com"}
	for _, name := range []string{"o/../../orgs/x", "../r", "o/..", "o/r/extra", "o", "o/r?x=1", "o/r#f", "o/%2e%2e", "./r"} {
		if u, err := g.TarballURL(repo(name), sha); err == nil {
			t.Fatalf("%q became %s", name, u)
		}
	}
	if _, err := g.TarballURL(repo("o/r"), "HEAD"); err == nil {
		t.Fatal("a ref that is not a sha")
	}
	other := repo("o/r")
	other.APIBase = "https://evil.example"
	if _, err := g.TarballURL(other, sha); err == nil {
		t.Fatal("another API base")
	}
	gl := repo("o/r")
	gl.Provider = protocol.GitProviderGitlab
	if _, err := g.TarballURL(gl, sha); err == nil {
		t.Fatal("unsupported provider")
	}
}

func TestRevokeDeletesTheInstallationToken(t *testing.T) {
	var got string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = r.Method + " " + r.URL.Path + " " + r.Header.Get("Authorization")
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()
	if err := (GitHub{APIBase: srv.URL}).Revoke(context.Background(), "ghs_x"); err != nil {
		t.Fatal(err)
	}
	if got != "DELETE /installation/token Bearer ghs_x" {
		t.Fatal(got)
	}
}

func TestRevokeNeverSendsAPersonalTokenToGitHub(t *testing.T) {
	calls := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls++
		w.WriteHeader(http.StatusForbidden)
	}))
	defer srv.Close()
	for _, tok := range []string{"ghp_x", "github_pat_x", "gho_x", "ghu_x"} {
		if err := (GitHub{APIBase: srv.URL, KeepPersonalTokens: true}).Revoke(context.Background(), tok); err != nil {
			t.Fatalf("dev cell, %s: %v", tok, err)
		}
		// A production cell refuses it (TestAProductionCellRefusesAPersonalToken); it never reaches GitHub either way.
		if err := (GitHub{APIBase: srv.URL}).Revoke(context.Background(), tok); !errors.Is(err, ErrPersonalToken) {
			t.Fatalf("cell, %s: %v", tok, err)
		}
	}
	if calls != 0 {
		t.Fatalf("a personal token reached GitHub %d times", calls)
	}
}

// The threat: a personal access token is the user's whole GitHub, valid until they revoke it, and the cell runs PR
// code next to the checkout it fetched with it. Revoke returned nil for one on every cell, so a production cell took
// it and left it valid; ErrPersonalToken was never returned. Now a cell that does not keep them (-dev) refuses one
// before the download (Accepts) and at the revocation, and an installation token is still taken.
func TestAProductionCellRefusesAPersonalToken(t *testing.T) {
	prod, dev := GitHub{APIBase: "https://api.github.com"}, GitHub{APIBase: "https://api.github.com", KeepPersonalTokens: true}
	for _, tok := range []string{"ghp_x", "github_pat_x", "gho_x", "ghu_x"} {
		if err := prod.Accepts(tok); !errors.Is(err, ErrPersonalToken) {
			t.Fatalf("production cell accepts %s: %v", tok, err)
		}
		if err := dev.Accepts(tok); err != nil {
			t.Fatalf("dev cell refuses %s: %v", tok, err)
		}
	}
	if err := prod.Accepts("ghs_x"); err != nil {
		t.Fatalf("an installation token is refused: %v", err)
	}
}

// A worker older than the hub source path could hand a cell the product's
// source ticket as a download token. Accepts took it (it is no personal
// token) and the cell sent it to GitHub as a Bearer and to DELETE
// /installation/token. Now every cell, dev too, refuses it before the
// download, and its revocation sends nothing.
func TestACellNeverSendsASourceTicketToTheForge(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()
	ticket := "kodus-source:v1.payload.signature"
	for _, g := range []GitHub{{APIBase: srv.URL}, {APIBase: srv.URL, KeepPersonalTokens: true}} {
		if err := g.Accepts(ticket); !errors.Is(err, ErrSourceTicket) {
			t.Fatalf("a cell (keep personal %v) accepts a source ticket: %v", g.KeepPersonalTokens, err)
		}
		if err := g.Revoke(context.Background(), ticket); err != nil {
			t.Fatalf("revoke: %v", err)
		}
	}
	if n := calls.Load(); n != 0 {
		t.Fatalf("a source ticket reached the forge %d times", n)
	}
}
