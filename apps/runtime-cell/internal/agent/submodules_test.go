package agent

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

const commonsToken = "submodule-token-commons-0123456789"

func commonsSubmodule(path string) []protocol.ClaimAcquireBodySubmodulesItem {
	return []protocol.ClaimAcquireBodySubmodulesItem{{
		Path:      path,
		Repo:      protocol.RepoRef{Provider: protocol.GitProviderGithub, FullName: "o/ledger", APIBase: "https://api.github.com"},
		Sha:       "64251a5000000000000000000000000000000000",
		RepoToken: commonsToken,
	}}
}

// A submodule the recipe lists is fetched at the commit the claim pins, with
// its own token (revoked), into its path of the claim's repository.
func TestASubmoduleIsFetchedIntoItsPathAtItsCommit(t *testing.T) {
	w := newWSHarness(t)
	b := w.acquireBody()
	b.Submodules = commonsSubmodule("vendor/commons")
	if err := w.handle("claim-1", protocol.MessageTypeClaimAcquire, b); err != nil {
		t.Fatal(err)
	}
	w.conn.next(t, isReady)
	if got := w.fetchedRepos(); !slices.Equal(got, []string{"o/r@" + testSHA[:7], "o/ledger@64251a5"}) {
		t.Fatalf("fetched %v", got)
	}
	got, err := os.ReadFile(filepath.Join(w.claimDir("claim-1"), "repo", "vendor", "commons", "README.md"))
	if err != nil || string(got) != "ledger" {
		t.Fatalf("submodule content %q, %v", got, err)
	}
	if rev := w.rev.tokens(); !slices.Contains(rev, commonsToken) || !slices.Contains(rev, "ghs_download") {
		t.Fatalf("revoked %v", rev)
	}
}

// A submodule whose repository cannot be downloaded ends the claim naming
// its path: it never boots with the directory empty, and the token is revoked.
func TestASubmoduleThatCannotBeFetchedBlocksTheClaim(t *testing.T) {
	w := newWSHarness(t, "ledger")
	b := w.acquireBody()
	b.Submodules = commonsSubmodule("vendor/commons")
	if err := w.handle("claim-1", protocol.MessageTypeClaimAcquire, b); err != nil {
		t.Fatal(err)
	}
	f := w.conn.next(t, isFailed).(*protocol.ClaimFailedBody)
	if f.Signature != "submodule_fetch" || !strings.Contains(f.Reason, "vendor/commons") || strings.Contains(f.Reason, commonsToken) {
		t.Fatalf("claim.failed %+v", f)
	}
	w.a.Wait()
	if rev := w.rev.tokens(); !slices.Contains(rev, commonsToken) {
		t.Fatalf("revoked %v", rev)
	}
}

// A path the repository already fills (a file, a directory with content) is
// not a submodule to fetch into: the claim is refused, and the token revoked.
func TestASubmodulePathTheRepositoryFillsIsRefused(t *testing.T) {
	w := newWSHarness(t)
	b := w.acquireBody()
	b.Submodules = commonsSubmodule("README.md")
	if err := w.handle("claim-1", protocol.MessageTypeClaimAcquire, b); err != nil {
		t.Fatal(err)
	}
	f := w.conn.next(t, isFailed).(*protocol.ClaimFailedBody)
	if f.Signature != "submodule_fetch" || !strings.Contains(f.Reason, "README.md") {
		t.Fatalf("claim.failed %+v", f)
	}
	w.a.Wait()
	if rev := w.rev.tokens(); !slices.Contains(rev, commonsToken) {
		t.Fatalf("revoked %v", rev)
	}
}

func TestSubmoduleDirStaysInsideTheRepository(t *testing.T) {
	repo := t.TempDir()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.MkdirAll(filepath.Join(repo, "packages", "empty"), 0o755))
	must(os.MkdirAll(filepath.Join(repo, "packages", "full"), 0o755))
	must(os.WriteFile(filepath.Join(repo, "packages", "full", "x"), []byte("x"), 0o644))
	must(os.WriteFile(filepath.Join(repo, "file"), []byte("x"), 0o644))
	must(os.Symlink(t.TempDir(), filepath.Join(repo, "link")))
	for path, ok := range map[string]bool{
		"packages/empty":   true,
		"packages/new/one": true,
		"packages/full":    false,
		"file":             false,
		"file/below":       false,
		"link/below":       false,
		"../out":           false,
		"a/../b":           false,
		"/abs":             false,
		"a/.git":           false,
		".":                false,
		"":                 false,
	} {
		dir, err := submoduleDir(repo, path)
		if (err == nil) != ok {
			t.Errorf("%q: %v", path, err)
		}
		if ok && dir != filepath.Join(repo, path) {
			t.Errorf("%q: dir %s", path, dir)
		}
	}
}

func TestMissingSubmodulesAreTheListedOnesTheClaimDidNotBring(t *testing.T) {
	acq := protocol.ClaimAcquireBody{Submodules: commonsSubmodule("vendor/commons")}
	if got := missingSubmodules([]string{"vendor/commons", "vendor/other"}, acq); !slices.Equal(got, []string{"vendor/other"}) {
		t.Fatalf("missing %v", got)
	}
	if got := missingSubmodules(nil, protocol.ClaimAcquireBody{}); len(got) != 0 {
		t.Fatalf("missing %v", got)
	}
}
