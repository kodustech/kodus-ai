package dockercli

import (
	"context"
	"slices"
	"testing"
)

// buildArgs is the docker arguments of the cell's build for b.
func buildArgs(t *testing.T, b BuildRun) []string {
	t.Helper()
	var got []string
	c := CLI{Run: func(_ context.Context, _ []byte, _ string, args ...string) ([]byte, error) {
		got = args
		return nil, nil
	}}
	b.Image, b.Runtime, b.Network, b.Address, b.Resolv, b.Context, b.Dockerfile, b.Tag, b.Out = "buildkit", "runsc", "n", "10.0.0.9", "/r", "/c", "Dockerfile", "t:c", t.TempDir()
	if err := c.RunBuild(context.Background(), b); err != nil {
		t.Fatal(err)
	}
	return got
}

// flagValues are the values after every occurrence of flag.
func flagValues(args []string, flag string) []string {
	var out []string
	for i, a := range args {
		if a == flag && i+1 < len(args) {
			out = append(out, args[i+1])
		}
	}
	return out
}

const specRef = "store.example:5000/kodus-ci/o-a/e-b/cache:s-1"

// The goal: the exact export spec. Every attribute is a defect that was met: mode=max (the intermediate layers),
// compression=zstd with force-compression=true (BuildKit reuses the image output's uncompressed blobs otherwise, and a
// registry cuts the upload of a raw multi-GB layer), oci-mediatypes=true (zstd needs them), ignore-error=true (the
// build outlives a cache problem; the cell verifies the manifest itself, cache_report.go).
func TestTheRegistryExportSpecIsExact(t *testing.T) {
	got := flagValues(buildArgs(t, BuildRun{RemoteCacheTo: specRef}), "--export-cache")
	want := []string{"type=registry,ref=" + specRef + ",mode=max,compression=zstd,force-compression=true,oci-mediatypes=true,ignore-error=true"}
	if !slices.Equal(got, want) {
		t.Fatalf("export specs %q, want %q", got, want)
	}
}

// The goal: the import carries no export attribute (an import with mode or compression is read differently by
// BuildKit), and an insecure registry (a loopback http store) says so on both.
func TestTheRegistryImportSpecIsExactAndInsecureIsMarkedOnBoth(t *testing.T) {
	args := buildArgs(t, BuildRun{RemoteCacheFrom: specRef})
	if got := flagValues(args, "--import-cache"); !slices.Equal(got, []string{"type=registry,ref=" + specRef}) {
		t.Fatalf("import specs %q", got)
	}
	if got := flagValues(args, "--export-cache"); len(got) != 0 {
		t.Fatalf("an import-only build exports %q", got)
	}
	args = buildArgs(t, BuildRun{RemoteCacheFrom: specRef, RemoteCacheTo: specRef, RemoteCacheInsecure: true})
	if got := flagValues(args, "--import-cache"); !slices.Equal(got, []string{"type=registry,ref=" + specRef + ",registry.insecure=true"}) {
		t.Fatalf("insecure import specs %q", got)
	}
	got := flagValues(args, "--export-cache")
	if len(got) != 1 || got[0] != "type=registry,ref="+specRef+",mode=max,compression=zstd,force-compression=true,oci-mediatypes=true,ignore-error=true,registry.insecure=true" {
		t.Fatalf("insecure export specs %q", got)
	}
}

// The goal: a build with no remote cache attached passes neither flag, and one with the cell's local cache too passes
// both kinds side by side (the local import is not the registry's).
func TestNoRegistryCacheNoFlagsAndLocalCacheStaysLocal(t *testing.T) {
	args := buildArgs(t, BuildRun{})
	if len(flagValues(args, "--import-cache"))+len(flagValues(args, "--export-cache")) != 0 {
		t.Fatalf("a build with no cache passes cache flags: %v", args)
	}
	args = buildArgs(t, BuildRun{CacheFrom: "/gen", CacheTo: "/out", RemoteCacheFrom: specRef})
	if got := flagValues(args, "--import-cache"); !slices.Equal(got, []string{"type=local,src=/cache-in", "type=registry,ref=" + specRef}) {
		t.Fatalf("import specs %q", got)
	}
	if got := flagValues(args, "--export-cache"); !slices.Equal(got, []string{"type=local,dest=/cache-out,mode=max,compression=zstd"}) {
		t.Fatalf("export specs %q", got)
	}
}
