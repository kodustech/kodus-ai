//go:build unix

package registry

import (
	"context"
	"errors"
	"io/fs"
	"log/slog"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
)

// testDirs owns the host directories as a cell that runs as the test's
// user: the builder's chowns are not applied, ownership is read from stat.
type testDirs struct{}

func (testDirs) BuilderDir(p string) error          { return os.MkdirAll(p, 0o700) }
func (testDirs) Builder() (uid, gid int)            { return 1000, 1000 }
func (testDirs) Self() int                          { return os.Geteuid() }
func (testDirs) Chown(string, int, int) error       { return nil }
func (testDirs) Owner(info fs.FileInfo) (int, bool) { return statOwner(info) }

func statOwner(info fs.FileInfo) (int, bool) {
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return 0, false
	}
	return int(st.Uid), true
}

func testRegistries(t *testing.T) *Registries {
	t.Helper()
	return New(Config{
		CellID: "cell-1", Image: "registry@sha256:abc", Root: t.TempDir(), KeepBytes: 40 << 30, EnvKey: envKey,
		Dirs: testDirs{}, Now: time.Now, Log: func() *slog.Logger { return slog.New(slog.DiscardHandler) },
	})
}

func envKey(org, env string) string { return org + "-" + env }

func seedDir(s *Registries) string {
	return filepath.Join(s.cfg.Root, envKey("org-a", "env-1"), "seed")
}

func writeFile(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

// writeBlob puts a blob in a registry storage as distribution lays it out.
func writeBlob(t *testing.T, storage, sum string, mode os.FileMode) string {
	t.Helper()
	p := filepath.Join(storage, V2, "blobs", "sha256", sum[:2], sum, "data")
	writeFile(t, p, "layer "+sum)
	if err := os.Chmod(p, mode); err != nil {
		t.Fatal(err)
	}
	return p
}

// A seed storage is wiped only while no build holds it: a build that takes it
// up while a wipe is under way keeps what it writes there, whether the wipe
// is the end of the build before it or the first build finding it past its
// bound. The wipe still takes the old seed.
func TestASeedWipeKeepsWhatABuildThatStartedMeanwhileWrote(t *testing.T) {
	for name, atStart := range map[string]bool{"at the end of the build that held it": false, "when the first build finds it past its bound": true} {
		t.Run(name, func(t *testing.T) {
			s := testRegistries(t)
			key := envKey("org-a", "env-1")
			seed := seedDir(s)
			if err := s.cfg.Dirs.BuilderDir(seed); err != nil {
				t.Fatal(err)
			}
			old := writeBlob(t, seed, strings.Repeat("a", 64), 0o444)
			var fresh string
			release := func() {}
			meanwhile := func() {
				s.hooks.seedWiping = nil
				release = s.hold(key, seed, "")
				if err := s.cfg.Dirs.BuilderDir(seed); err != nil {
					t.Fatal(err)
				}
				fresh = writeBlob(t, seed, strings.Repeat("f", 64), 0o644)
			}
			if atStart {
				s.cfg.KeepBytes = 1
				s.hooks.seedWiping = meanwhile
				defer s.hold(key, seed, "")()
			} else {
				defer s.hold(key, seed, "")()
				s.hooks.seedWiping = meanwhile
				s.wipeSeed(key, seed)
			}
			defer func() { release() }()
			if fresh == "" {
				t.Fatal("no wipe ran")
			}
			if _, err := os.Stat(fresh); err != nil {
				t.Fatalf("the wipe took what the later build wrote: %v", err)
			}
			if _, err := os.Stat(old); !errors.Is(err, fs.ErrNotExist) {
				t.Fatalf("the old seed stayed: %v", err)
			}
		})
	}
}

// A pull request's storage gets only the seed's own sealed blobs: a blob
// whose directory is swapped for a link while the cell links it (the seed's
// directories are the builder's) is left out, never the file the link
// points to.
func TestASeedBlobSwappedForALinkIsNotGivenToAPullRequest(t *testing.T) {
	s := testRegistries(t)
	seed := seedDir(s)
	if err := s.cfg.Dirs.BuilderDir(seed); err != nil {
		t.Fatal(err)
	}
	sum := strings.Repeat("a", 64)
	writeBlob(t, seed, sum, 0o444)
	bait := filepath.Join(t.TempDir(), "bait")
	writeFile(t, filepath.Join(bait, "data"), "not a blob of the seed")
	if err := os.Chmod(filepath.Join(bait, "data"), 0o444); err != nil {
		t.Fatal(err)
	}
	s.hooks.seedLinking = func(path string) {
		dir := filepath.Dir(path)
		if err := os.Rename(dir, dir+".moved"); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(bait, dir); err != nil {
			t.Fatal(err)
		}
	}
	storage := filepath.Join(s.cfg.Root, "claims", "pr")
	if err := s.cfg.Dirs.BuilderDir(storage); err != nil {
		t.Fatal(err)
	}
	n, err := s.linkSeed(seed, storage, Repo("api"))
	if err != nil {
		t.Fatal(err)
	}
	data := filepath.Join(storage, V2, "blobs", "sha256", sum[:2], sum, "data")
	if got, rerr := os.ReadFile(data); n != 0 || rerr == nil {
		t.Fatalf("linked %d blobs; the pull request's storage holds %q", n, got)
	}
}

// An incremental setup on a host made from a template added its image's new
// layers to the seed, which was wiped only past its bound: the template grew
// by a couple of GB a generation until a setup no longer fitted the disk. The
// first seeding build of a new claim starts from an empty seed; the claim's
// other seeding builds (one per service) keep what it wrote, and a seed
// another build holds stays.
func TestASetupStartsTheSeedOverAndItsServicesShareIt(t *testing.T) {
	s := testRegistries(t)
	key := envKey("org-a", "env-1")
	seed := seedDir(s)
	if err := s.cfg.Dirs.BuilderDir(seed); err != nil {
		t.Fatal(err)
	}
	old := writeBlob(t, seed, strings.Repeat("a", 64), 0o444)

	release := s.hold(key, seed, "claim-setup")
	s.renewSeed(key, seed, "claim-setup")
	if _, err := os.Stat(old); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("the previous setup's blob stayed: %v", err)
	}
	if err := s.cfg.Dirs.BuilderDir(seed); err != nil {
		t.Fatal(err)
	}
	api := writeBlob(t, seed, strings.Repeat("b", 64), 0o444)
	release()

	release = s.hold(key, seed, "claim-setup")
	s.renewSeed(key, seed, "claim-setup")
	release()
	if _, err := os.Stat(api); err != nil {
		t.Fatalf("the same setup's next service wiped its first one: %v", err)
	}

	// A seeding build of another claim holds it.
	held := s.hold(key, seed, "claim-other")
	release = s.hold(key, seed, "claim-next")
	s.renewSeed(key, seed, "claim-next")
	release()
	held()
	release = s.hold(key, seed, "claim-next")
	s.renewSeed(key, seed, "claim-next")
	release()
	if _, err := os.Stat(api); err != nil {
		t.Fatalf("a seed another build held was wiped, at once or by the claim's next service: %v", err)
	}

	// The next setup's services hold the seed side by side before either
	// renews it: the seed still starts over, once.
	first := s.hold(key, seed, "claim-parallel")
	second := s.hold(key, seed, "claim-parallel")
	s.renewSeed(key, seed, "claim-parallel")
	if _, err := os.Stat(api); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("a setup whose services hold the seed side by side kept the previous one: %v", err)
	}
	if err := s.cfg.Dirs.BuilderDir(seed); err != nil {
		t.Fatal(err)
	}
	web := writeBlob(t, seed, strings.Repeat("c", 64), 0o444)
	s.renewSeed(key, seed, "claim-parallel")
	first()
	second()
	if _, err := os.Stat(web); err != nil {
		t.Fatalf("the setup's second service wiped what its first wrote: %v", err)
	}

	// Two setups overlap: B's first service writes while A's later service
	// seeds and A ends; B's next service must not wipe what B's first wrote.
	a := s.hold(key, seed, "claim-a")
	s.renewSeed(key, seed, "claim-a")
	b := s.hold(key, seed, "claim-b")
	s.renewSeed(key, seed, "claim-b")
	if err := s.cfg.Dirs.BuilderDir(seed); err != nil {
		t.Fatal(err)
	}
	bFirst := writeBlob(t, seed, strings.Repeat("d", 64), 0o444)
	aLater := s.hold(key, seed, "claim-a")
	s.renewSeed(key, seed, "claim-a")
	aLater()
	a()
	bNext := s.hold(key, seed, "claim-b")
	s.renewSeed(key, seed, "claim-b")
	bNext()
	b()
	if _, err := os.Stat(bFirst); err != nil {
		t.Fatalf("a setup's next service wiped its first one's seed after another setup overlapped: %v", err)
	}
}

// prRef is a pull request build's machine on the environment of seedDir.
func prRef(claim string) driver.MachineRef {
	return driver.MachineRef{MachineID: "m-" + claim, Tags: map[string]string{driver.TagOrg: "org-a", driver.TagEnv: "env-1", driver.TagClaim: claim}}
}

var errStopHere = errors.New("stop the start here")

// A pull request build reads the seed only while it links its sealed blobs
// into its own storage (hard links, which outlive the seed): it does not hold
// the seed for the rest of its build, so a build that ends meanwhile still
// wipes a seed past its bound, and the next one starts from the first hold.
func TestAPullRequestBuildHoldsTheSeedOnlyWhileItLinksIt(t *testing.T) {
	s := testRegistries(t)
	key := envKey("org-a", "env-1")
	seed := seedDir(s)
	writeBlob(t, seed, strings.Repeat("a", 64), 0o444)
	heldAfterLink := -1
	s.cfg.Network = func(context.Context) (string, error) {
		s.mu.Lock()
		heldAfterLink = s.holds[key]
		s.mu.Unlock()
		return "", errStopHere
	}
	if _, err := s.Start(context.Background(), prRef("claim-pr"), "api", "net-claim", netip.MustParseAddr("10.0.0.2"), false); !errors.Is(err, errStopHere) {
		t.Fatalf("start: %v", err)
	}
	if heldAfterLink != 0 {
		t.Fatalf("the pull request build still held the seed after linking it: %d holds", heldAfterLink)
	}
}

// A pull request build that is linking the seed never keeps a setup from
// starting the seed over: what it linked is its own (hard links), and a blob
// it had not linked yet is left out.
func TestASetupRenewsTheSeedWhileAPullRequestLinksIt(t *testing.T) {
	s := testRegistries(t)
	key := envKey("org-a", "env-1")
	seed := seedDir(s)
	old := writeBlob(t, seed, strings.Repeat("a", 64), 0o444)
	s.cfg.Network = func(context.Context) (string, error) { return "", errStopHere }
	var renewed bool
	s.hooks.seedLinking = func(string) {
		s.hooks.seedLinking = nil
		release := s.hold(key, seed, "claim-setup")
		defer release()
		s.renewSeed(key, seed, "claim-setup")
		_, err := os.Stat(old)
		renewed = errors.Is(err, fs.ErrNotExist)
	}
	_, _ = s.Start(context.Background(), prRef("claim-pr"), "api", "net-claim", netip.MustParseAddr("10.0.0.2"), false)
	if !renewed {
		t.Fatal("a pull request linking the seed kept the setup from starting it over")
	}
}

// A setup that finds the seed held by another setup's build writes on top of
// it without renewing it: it does not take the seed over. The setup that
// renewed it keeps it, and its next service (once its first one ended) does
// not wipe what its first one wrote.
func TestASetupThatDidNotRenewTheSeedDoesNotTakeItOver(t *testing.T) {
	s := testRegistries(t)
	key := envKey("org-a", "env-1")
	seed := seedDir(s)
	writeBlob(t, seed, strings.Repeat("a", 64), 0o444)

	a := s.hold(key, seed, "claim-a")
	s.renewSeed(key, seed, "claim-a")
	if err := s.cfg.Dirs.BuilderDir(seed); err != nil {
		t.Fatal(err)
	}
	aFirst := writeBlob(t, seed, strings.Repeat("b", 64), 0o444)
	b := s.hold(key, seed, "claim-b")
	s.renewSeed(key, seed, "claim-b")
	bFirst := writeBlob(t, seed, strings.Repeat("c", 64), 0o444)
	a()
	b()

	aNext := s.hold(key, seed, "claim-a")
	s.renewSeed(key, seed, "claim-a")
	aNext()
	if _, err := os.Stat(aFirst); err != nil {
		t.Fatalf("the setup that renewed the seed wiped its own first service's blob: %v", err)
	}
	bNext := s.hold(key, seed, "claim-b")
	s.renewSeed(key, seed, "claim-b")
	bNext()
	if _, err := os.Stat(bFirst); err != nil {
		t.Fatalf("the setup that wrote on top of the seed wiped its own first service's blob: %v", err)
	}

	next := s.hold(key, seed, "claim-next")
	s.renewSeed(key, seed, "claim-next")
	next()
	if _, err := os.Stat(aFirst); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("the next setup kept the previous generation: %v", err)
	}
}
