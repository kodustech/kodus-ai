package buildprogress

import (
	"os"
	"testing"
)

func readFixture(t *testing.T, name string) *Tracker {
	t.Helper()
	b, err := os.ReadFile("testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	tr := New()
	feed(tr, string(b))
	return tr
}

// The build cache path's reading of BuildKit, on output recorded from a real BuildKit and a distribution registry
// (internal/dockercli/cache_smoke_test.go): an import that finds no manifest is a miss and not a failure, and the
// build's steps are not cached.
func TestRecordedCacheImportMissIsNotFoundAndNotAFailure(t *testing.T) {
	tr := readFixture(t, "cache-import-miss.txt")
	if got := tr.CacheImport(); got != ImportNotFound {
		t.Fatalf("CacheImport = %v, want ImportNotFound", got)
	}
	if f, failed := tr.Failure(); failed {
		t.Fatalf("the miss was taken for the build's failure: %+v", f)
	}
	if s := tr.Summary(3); s.Cached != 0 || s.Errored != 0 {
		t.Fatalf("summary %+v", s)
	}
}

// The same on a build that found the manifest: the import is read, and both layers come from the cache.
func TestRecordedCacheImportHitIsReadAndItsLayersAreCached(t *testing.T) {
	tr := readFixture(t, "cache-import-hit.txt")
	if got := tr.CacheImport(); got != ImportRead {
		t.Fatalf("CacheImport = %v, want ImportRead", got)
	}
	if _, failed := tr.Failure(); failed {
		t.Fatal("a hit has no failure")
	}
	if s := tr.Summary(3); s.Cached != 2 || s.Errored != 0 {
		t.Fatalf("summary %+v, want 2 cached steps", s)
	}
}

// An import that cannot read the cache for another reason than its absence (a token the registry refuses) is not a
// miss: the hub tells the two apart, a missing cache is the first build's, a refused one is a defect.
func TestACacheImportThatIsRefusedIsAnErrorNotAMiss(t *testing.T) {
	tr := New()
	feed(tr, `#3 importing cache manifest from registry.example/o/cache:s-1
#3 ERROR: failed to configure registry cache importer: registry.example/o/cache:s-1: unexpected status from HEAD request: 401 Unauthorized
#4 [app 1/1] RUN true
#4 DONE 0.4s
`)
	if got := tr.CacheImport(); got != ImportFailed {
		t.Fatalf("CacheImport = %v, want ImportFailed", got)
	}
	if _, failed := tr.Failure(); failed {
		t.Fatal("a refused cache import failed the build")
	}
}

// A build with no import attached prints no import step.
func TestABuildWithoutAnImportHasNoImportOutcome(t *testing.T) {
	tr := New()
	feed(tr, goBuild)
	if got := tr.CacheImport(); got != ImportNone {
		t.Fatalf("CacheImport = %v, want ImportNone", got)
	}
}
