package gitsource

import (
	"context"
	"encoding/base64"
	"io/fs"
	"net/http"
	"net/http/cgi" //nolint:gosec // G504: a test server on loopback
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/tarball"
)

const testToken = "ghs_test-installation-token"

// forge is a GitHub-shaped server over one real repository: its tarball API
// and its clone URL, both only with the token.
type forge struct {
	t    *testing.T
	repo string
	srv  *httptest.Server

	mu        sync.Mutex
	tarballs  int
	asked     int // HEAD of an archive
	revoked   int
	gitCalls  int
	refuseGit bool
}

// newForge serves a SHA-1 repository; newForgeOf one of the given object format.
func newForge(t *testing.T) *forge { return newForgeOf(t, "sha1") }

func newForgeOf(t *testing.T, format string) *forge {
	t.Helper()
	bin, err := exec.LookPath("git")
	if err != nil {
		t.Skip("no git here")
	}
	f := &forge{t: t, repo: filepath.Join(t.TempDir(), "acme", "shop.git")}
	if err := os.MkdirAll(f.repo, 0o755); err != nil {
		t.Fatal(err)
	}
	f.git("init", "-q", "-b", "main", "--object-format="+format)
	f.git("config", "uploadpack.allowFilter", "true")
	f.git("config", "uploadpack.allowAnySHA1InWant", "true")
	backend := &cgi.Handler{Path: bin, Args: []string{"http-backend"}, Env: []string{"GIT_PROJECT_ROOT=" + filepath.Dir(filepath.Dir(f.repo)), "GIT_HTTP_EXPORT_ALL=1"}, InheritEnv: []string{"PATH"}}
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		switch {
		case strings.HasPrefix(r.URL.Path, "/api/v3/repos/acme/shop/tarball/") && r.Header.Get("Authorization") == "Bearer "+testToken:
			if r.Method == http.MethodHead {
				f.asked++
				return
			}
			f.tarballs++
			sha := filepath.Base(r.URL.Path)
			_, _ = w.Write(f.git("archive", "--format=tar.gz", "--prefix=acme-shop-"+sha[:7]+"/", sha)) //nolint:gosec,contextcheck // G705: a test server's archive; git() is the test's own
		case strings.HasPrefix(r.URL.Path, "/acme/shop.git/") && r.Header.Get("Authorization") == "Basic "+base64.StdEncoding.EncodeToString([]byte("x-access-token:"+testToken)):
			f.gitCalls++
			if f.refuseGit {
				http.Error(w, "no", http.StatusForbidden)
				return
			}
			backend.ServeHTTP(w, r)
		default:
			http.Error(w, "unauthorized", http.StatusUnauthorized)
		}
	}))
	t.Cleanup(f.srv.Close)
	return f
}

func (f *forge) git(args ...string) []byte {
	f.t.Helper()
	c := exec.CommandContext(context.Background(), "git", append([]string{"-C", f.repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false"}, args...)...)
	out, err := c.Output()
	if err != nil {
		f.t.Fatalf("git %v: %v", args, err)
	}
	return out
}

// commit makes the work tree what files say ("" removes a path) and commits.
func (f *forge) commit(files map[string]string) string {
	f.t.Helper()
	for p, body := range files {
		full := filepath.Join(f.repo, p)
		if body == "" {
			if err := os.Remove(full); err != nil {
				f.t.Fatal(err)
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			f.t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(body), 0o644); err != nil {
			f.t.Fatal(err)
		}
	}
	f.git("add", "-A")
	f.git("commit", "-q", "--allow-empty", "-m", "c")
	return strings.TrimSpace(string(f.git("rev-parse", "HEAD")))
}

func (f *forge) Accepts(string) error { return nil }
func (f *forge) Revoke(context.Context, string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.revoked++
	return nil
}

// fetch is the cell's fetch of sha, with cache when given.
func (f *forge) fetch(cache *tarball.RepoCache, sha string) (string, tarball.Stats) {
	f.t.Helper()
	return f.fetchAs(cache, sha, false)
}

func (f *forge) fetchAs(cache *tarball.RepoCache, sha string, whole bool) (string, tarball.Stats) {
	f.t.Helper()
	g := GitHub{APIBase: f.srv.URL + "/api/v3"}
	repo := protocol.RepoRef{Provider: protocol.GitProviderGithub, APIBase: g.APIBase, FullName: "acme/shop"}
	url, err := g.TarballURL(repo, sha)
	if err != nil {
		f.t.Fatal(err)
	}
	dest := filepath.Join(f.t.TempDir(), "repo")
	st, err := tarball.FetchExtractRevoke(context.Background(), tarball.FetchOptions{URL: url, Token: testToken, Dest: dest, WorkDir: f.t.TempDir(), Extractor: tarball.InProcessExtractor{}, Revoker: f, Cache: cache, RepoKey: "github " + repo.FullName, SHA: sha, Delta: g.DeltaFor(repo), Whole: whole})
	if err != nil {
		f.t.Fatal(err)
	}
	return dest, st
}

// tree is every path under dir with its type, executable bit and content.
func tree(t *testing.T, dir string) map[string]string {
	t.Helper()
	out := map[string]string{}
	if err := filepath.WalkDir(dir, func(p string, e fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(dir, p)
		info, err := e.Info()
		if err != nil {
			return err
		}
		switch {
		case e.IsDir():
			out[rel] = "dir"
		case info.Mode()&fs.ModeSymlink != 0:
			to, _ := os.Readlink(p)
			out[rel] = "link " + to
		default:
			b, err := os.ReadFile(p) //nolint:gosec // G304,G122: a test's own directory
			if err != nil {
				return err
			}
			out[rel] = info.Mode().Perm().String() + " " + string(b)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	return out
}

func sameTree(t *testing.T, got, want string) {
	t.Helper()
	g, w := tree(t, got), tree(t, want)
	for p, v := range w {
		if g[p] != v {
			t.Errorf("%s: got %q, want %q", p, g[p], v)
		}
	}
	for p := range g {
		if _, ok := w[p]; !ok {
			t.Errorf("%s is not in the commit's archive", p)
		}
	}
}

func (f *forge) counts() (tarballs, gitCalls, revoked int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.tarballs, f.gitCalls, f.revoked
}

// The second commit of a repository comes as what differs from the first, and
// is file by file the tree its whole archive holds.
func TestACachedCommitBecomesAnotherWithOnlyWhatDiffers(t *testing.T) {
	f := newForge(t)
	base := f.commit(map[string]string{"keep.txt": "keep", "edit.txt": "one", "gone/deep/only.txt": "x", "wasfile": "f", "run.sh": "#!/bin/sh", ".gitattributes": "*.json linguist-generated=true\n"})
	head := func() string {
		f.commit(map[string]string{"wasfile": ""})
		f.git("update-index", "--chmod=+x", "run.sh")
		if err := os.Chmod(filepath.Join(f.repo, "run.sh"), 0o755); err != nil {
			t.Fatal(err)
		}
		return f.commit(map[string]string{"edit.txt": "two\n\x00binary", "gone/deep/only.txt": "", "wasfile/now-dir.txt": "same", "new/a b.txt": "same"})
	}()
	cache := &tarball.RepoCache{Dir: filepath.Join(t.TempDir(), "repo-cache")}
	if _, st := f.fetch(cache, base); st.Source != tarball.SourceDownload || st.Fallback != "no cached commit" {
		t.Fatalf("first fetch: %+v", st)
	}
	got, st := f.fetch(cache, head)
	if st.Source != tarball.SourceDelta || st.DeltaBase != base {
		t.Fatalf("second fetch: %+v", st)
	}
	if n, _, revoked := f.counts(); n != 1 || revoked != 2 {
		t.Errorf("%d tarballs and %d revocations, want 1 and 2", n, revoked)
	}
	want, _ := f.fetch(nil, head)
	sameTree(t, got, want)
	if err := filepath.WalkDir(cache.Dir, func(p string, e fs.DirEntry, err error) error {
		if err != nil || !e.Type().IsRegular() {
			return err
		}
		b, err := os.ReadFile(p) //nolint:gosec // G304,G122: a test's own directory
		if strings.Contains(string(b), testToken) || strings.Contains(string(b), base64.StdEncoding.EncodeToString([]byte("x-access-token:"+testToken))) {
			t.Errorf("%s holds the token", p)
		}
		return err
	}); err != nil {
		t.Fatal(err)
	}
}

// A SHA-256 repository's commits are 64 characters: the cell caches them and asks for what differs, as in a SHA-1 one.
func TestACachedCommitOfASHA256RepositoryBecomesAnother(t *testing.T) {
	f := newForgeOf(t, "sha256")
	base := f.commit(map[string]string{"keep.txt": "keep", "edit.txt": "one"})
	head := f.commit(map[string]string{"edit.txt": "two", "new.txt": "new"})
	if len(base) != 64 {
		t.Fatalf("the test repository is not SHA-256: %s", base)
	}
	cache := &tarball.RepoCache{Dir: filepath.Join(t.TempDir(), "repo-cache")}
	if _, st := f.fetch(cache, base); st.Source != tarball.SourceDownload || st.Fallback != "no cached commit" {
		t.Fatalf("first fetch: %+v", st)
	}
	got, st := f.fetch(cache, head)
	if st.Source != tarball.SourceDelta || st.DeltaBase != base {
		t.Fatalf("second fetch: %+v", st)
	}
	want, _ := f.fetch(nil, head)
	sameTree(t, got, want)
}

// A repository may keep files out of its archives: a delta may change them,
// and must leave them out as the archive does.
func TestADeltaLeavesOutWhatTheArchiveDoes(t *testing.T) {
	f := newForge(t)
	cache := &tarball.RepoCache{Dir: filepath.Join(t.TempDir(), "repo-cache")}
	f.fetch(cache, f.commit(map[string]string{"pkg/.gitattributes": "/docs export-ignore\n*.md export-ignore\n", "pkg/docs/deep/a.txt": "a", "pkg/README.md": "r", "pkg/code.ts": "1"}))
	head := f.commit(map[string]string{"pkg/docs/deep/a.txt": "b", "pkg/docs/new.txt": "n", "pkg/README.md": "", "pkg/CHANGES.md": "c", "pkg/code.ts": "2", "docs/b.txt": "kept"})
	got, st := f.fetch(cache, head)
	if st.Source != tarball.SourceDelta || st.DeltaFiles != 6 {
		t.Fatalf("%+v", st)
	}
	want, _ := f.fetch(nil, head)
	sameTree(t, got, want)
}

// A directory that comes or goes with its own .gitattributes changes nothing
// of the paths the commit left alone, so it is still a delta.
func TestADirectoryComesAndGoesWithItsAttributes(t *testing.T) {
	f := newForge(t)
	without := f.commit(map[string]string{"a.txt": "a", "docs/a.md": "a"})
	with := f.commit(map[string]string{"lib/.gitattributes": "docs export-ignore\n", "lib/docs/x.md": "x", "lib/code.ts": "1"})
	// Every file of the directory changes, and one leaves the archive.
	moved := f.commit(map[string]string{"lib/.gitattributes": "docs export-ignore\ncode.ts export-ignore\n", "lib/docs/x.md": "y", "lib/code.ts": "2", "lib/new.ts": "n"})
	for _, step := range [][2]string{{without, with}, {with, without}, {with, moved}, {moved, with}} {
		cache := &tarball.RepoCache{Dir: filepath.Join(t.TempDir(), "repo-cache")}
		f.fetch(cache, step[0])
		got, st := f.fetch(cache, step[1])
		if st.Source != tarball.SourceDelta {
			t.Fatalf("%+v", st)
		}
		want, _ := f.fetch(nil, step[1])
		sameTree(t, got, want)
	}
}

// The commit a setup fetched is what later claims differ from, not the one
// its host already held.
func TestASetupKeepsItsCommitForTheNextDelta(t *testing.T) {
	f := newForge(t)
	cache := &tarball.RepoCache{Dir: filepath.Join(t.TempDir(), "repo-cache")}
	f.fetch(cache, f.commit(map[string]string{"a.txt": "a"}))
	setup := f.commit(map[string]string{"a.txt": "b", "b.txt": "b"})
	if _, st := f.fetchAs(cache, setup, true); st.Source != tarball.SourceDownload {
		t.Fatalf("%+v", st)
	}
	head := f.commit(map[string]string{"a.txt": "c"})
	got, st := f.fetch(cache, head)
	if st.Source != tarball.SourceDelta || st.DeltaBase != setup || st.DeltaFiles != 1 {
		t.Fatalf("%+v", st)
	}
	want, _ := f.fetch(nil, head)
	sameTree(t, got, want)
}

func TestTheSameCommitComesFromTheCacheWithNoDownload(t *testing.T) {
	f := newForge(t)
	sha := f.commit(map[string]string{"a.txt": "a"})
	cache := &tarball.RepoCache{Dir: filepath.Join(t.TempDir(), "repo-cache")}
	want, _ := f.fetch(cache, sha)
	n, g, _ := f.counts()
	got, st := f.fetch(cache, sha)
	if n2, g2, _ := f.counts(); st.Source != tarball.SourceCached || n2 != n || g2 != g {
		t.Fatalf("%+v, %d tarballs and %d git calls after %d and %d", st, n2, g2, n, g)
	}
	if f.asked != 1 {
		t.Fatalf("asked the forge %d times whether the token reads the commit, want once", f.asked)
	}
	sameTree(t, got, want)

	// The copy on this host is no way around the repository's permissions.
	g2 := GitHub{APIBase: f.srv.URL + "/api/v3"}
	repo := protocol.RepoRef{Provider: protocol.GitProviderGithub, APIBase: g2.APIBase, FullName: "acme/shop"}
	url, err := g2.TarballURL(repo, sha)
	if err != nil {
		t.Fatal(err)
	}
	dest := filepath.Join(t.TempDir(), "repo")
	if _, err := tarball.FetchExtractRevoke(context.Background(), tarball.FetchOptions{URL: url, Token: "ghs_other", Dest: dest, WorkDir: t.TempDir(), Extractor: tarball.InProcessExtractor{}, Revoker: f, Cache: cache, RepoKey: "github " + repo.FullName, SHA: sha, Delta: g2.DeltaFor(repo)}); err == nil || !strings.Contains(err.Error(), "401") {
		t.Fatalf("a token the forge refuses got: %v", err)
	}
	if left, _ := os.ReadDir(dest); len(left) != 0 {
		t.Fatalf("a refused token left %d entries", len(left))
	}
}

// Links come, move, become files and directories and back with the delta, as
// the whole archive has them.
func TestADeltaCarriesSymlinks(t *testing.T) {
	f := newForge(t)
	link := func(target, p string) {
		t.Helper()
		full := filepath.Join(f.repo, p)
		if err := os.RemoveAll(full); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, full); err != nil {
			t.Fatal(err)
		}
	}
	link("a.txt", "moves")
	link("a.txt", "goes")
	link("dir", "becomes-file")
	base := f.commit(map[string]string{"a.txt": "a", "b.txt": "b", "dir/x.txt": "x", "was-dir/x.txt": "x", "was-file": "w"})
	cache := &tarball.RepoCache{Dir: filepath.Join(t.TempDir(), "repo-cache")}
	f.fetch(cache, base)
	link("b.txt", "moves")
	link("../dir", "deep/skills")
	link("dir", "was-dir")
	link("b.txt", "was-file")
	link("not-in-the-repo", "dangling")
	if err := os.Remove(filepath.Join(f.repo, "becomes-file")); err != nil {
		t.Fatal(err)
	}
	// text.txt's blob is the links' target too.
	head := f.commit(map[string]string{"goes": "", "becomes-file": "f", "text.txt": "b.txt"})
	got, st := f.fetch(cache, head)
	if st.Source != tarball.SourceDelta {
		t.Fatalf("%+v", st)
	}
	want, _ := f.fetch(nil, head)
	sameTree(t, got, want)
	if to, err := os.Readlink(filepath.Join(got, "deep", "skills")); err != nil || to != "../dir" {
		t.Fatalf("deep/skills leads to %q (%v)", to, err)
	}
}

// What a delta cannot say, or a forge that refuses git, costs the whole
// download and never a wrong tree.
func TestADifferenceItCannotSayDownloadsTheWholeArchive(t *testing.T) {
	for name, tc := range map[string]struct {
		change func(f *forge) string
		why    string
	}{
		"a symlink to an absolute path": {func(f *forge) string {
			if err := os.Symlink("/nowhere/a.txt", filepath.Join(f.repo, "link")); err != nil {
				t.Fatal(err)
			}
			return f.commit(nil)
		}, "absolute path"},
		"a commit that changes what the archive holds": {func(f *forge) string {
			return f.commit(map[string]string{".gitattributes": "a.txt export-ignore\n", "b.txt": "b"})
		}, "export-ignore"},
		"attributes over a path left as it was": {func(f *forge) string {
			return f.commit(map[string]string{"sub/.gitattributes": "old.txt export-ignore\n"})
		}, "export-ignore"},
		"a converted path": {func(f *forge) string {
			f.commit(map[string]string{"sub/.gitattributes": "*.txt export-subst\n"})
			return f.commit(map[string]string{"sub/v.txt": "$Format:%H$"})
		}, "export-subst"},
		"git refused": {func(f *forge) string { f.refuseGit = true; return f.commit(map[string]string{"a.txt": "b"}) }, "git fetch"},
	} {
		t.Run(name, func(t *testing.T) {
			f := newForge(t)
			cache := &tarball.RepoCache{Dir: filepath.Join(t.TempDir(), "repo-cache")}
			f.fetch(cache, f.commit(map[string]string{"a.txt": "a", "sub/old.txt": "o"}))
			head := tc.change(f)
			got, st := f.fetch(cache, head)
			if st.Source != tarball.SourceDownload || !strings.Contains(st.Fallback, tc.why) || strings.Contains(st.Fallback, testToken) {
				t.Fatalf("%+v", st)
			}
			want, _ := f.fetch(nil, head)
			sameTree(t, got, want)
		})
	}
}

func TestTheCloneURLIsTheAPIBasesOwn(t *testing.T) {
	for base, want := range map[string]string{"https://api.github.com": "https://github.com/acme/shop.git", "https://ghe.example.com/api/v3": "https://ghe.example.com/acme/shop.git", "https://ghe.example.com/other": ""} {
		got := ""
		if d, ok := (GitHub{APIBase: base}).DeltaFor(protocol.RepoRef{Provider: protocol.GitProviderGithub, APIBase: base, FullName: "acme/shop"}).(*Delta); ok {
			got = d.URL
		}
		if got != want {
			t.Errorf("%s: %q, want %q", base, got, want)
		}
	}
}
