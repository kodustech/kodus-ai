//go:build unix

package registry

import (
	"errors"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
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
		Dirs: testDirs{}, Log: func() *slog.Logger { return slog.New(slog.DiscardHandler) },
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

	// A build of another claim (a pull request linking the seed) holds it.
	held := s.hold(key, seed, "claim-pr")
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
