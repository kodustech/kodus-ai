package dockergvisor

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"strings"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/buildprogress"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/compose/sandbox"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/dockercli"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
)

// The goal: the whole decision of the build cache path in one table, kind of claim x cache input x the grant's rights
// -> does the build import the registry cache, does it export. A change to any rule (a Run's base side losing the
// grant, an overlay build that stops importing, a PR side that starts exporting) fails here.
func TestRegistryCacheDecisionMatrix(t *testing.T) {
	type kind struct {
		name         string
		setup, seeds bool
	}
	kinds := []kind{
		{"seeding setup (default branch)", true, true},
		{"setup that does not seed (a bake's)", true, false},
		{"pull request or Run side", false, false},
	}
	// Each cache input: whether a setup's build imports, whether another claim's does, and its protocol word.
	inputs := []struct {
		input                string
		setupImports, prSide bool
		word                 string
	}{
		{"cold", true, true, cacheInputCold},
		{"state_seed", false, true, cacheInputStateSeed},
		{"state_seed_exported", false, false, cacheInputStateSeed},
		{"state_seed_remote", false, false, cacheInputStateSeed},
		{stateOverlay, false, true, cacheInputStateOverlay},
		{"exported", false, false, cacheInputNone},
		{"remote", false, false, cacheInputNone},
	}
	for _, k := range kinds {
		for _, in := range inputs {
			for _, push := range []bool{true, false} {
				d, _ := bakeDriver(t)
				ref := machine("claim-matrix", bakeEnv)
				if k.setup {
					asSetup(d, ref, k.seeds)
				}
				d.bindPRStore(ref, driver.UpRequest{Ref: ref, ImageStore: cacheCreds(cacheToken, push)})
				var run dockercli.BuildRun
				stop := d.attachRemoteCache(context.Background(), ref, "api", &run, importsRemoteCache(in.input, k.setup))
				stop()
				// Only a seeding setup's builder holds the grant (cache_grant.go builderGrantOf); in.prSide is what a
				// PR side imported when its builder held the token too, and it now imports nothing through the registry.
				wantImport := k.setup && k.seeds && in.setupImports
				wantExport := k.setup && k.seeds && push
				if (run.RemoteCacheFrom != "") != wantImport {
					t.Errorf("%s, input %s: import = %q, want import %v", k.name, in.input, run.RemoteCacheFrom, wantImport)
				}
				if (run.RemoteCacheTo != "") != wantExport {
					t.Errorf("%s, input %s, push right %v: export = %q, want export %v", k.name, in.input, push, run.RemoteCacheTo, wantExport)
				}
				if wantExport && run.RemoteCacheTo != run.RemoteCacheFrom && wantImport {
					t.Errorf("%s: a build that imports and exports uses two references: %q %q", k.name, run.RemoteCacheFrom, run.RemoteCacheTo)
				}
				if got := cacheInputWord(in.input); got != in.word {
					t.Errorf("cacheInputWord(%s) = %s, want %s", in.input, got, in.word)
				}
			}
		}
	}
}

// The goal: the same decision through a real boot, on a state the cell keeps: the default branch's setup seeds the
// state (exports; it imports nothing, so the state holds every layer), and a Run's build on its overlay reads the
// state and never exports.
func TestRegistryCacheOnTheStateOfASeedingSetupAndAnOverlayRun(t *testing.T) {
	d, docker, _ := statefulDriver(t)
	build := sandbox.Build{Service: "api", Context: project(t), Dockerfile: "Dockerfile"}
	setup := machine("claim-setup", bakeEnv)
	asSetup(d, setup, true)
	d.bindPRStore(setup, driver.UpRequest{Ref: setup, ImageStore: cacheCreds(cacheToken, true)})
	boot(t, d, setup, build)
	got := docker.builds[len(docker.builds)-1]
	if got.RemoteCacheFrom != "" || got.RemoteCacheTo == "" {
		t.Fatalf("seeding setup on the state: import %q export %q", got.RemoteCacheFrom, got.RemoteCacheTo)
	}
	seedRef := got.RemoteCacheTo

	run := machine("claim-run", bakeEnv)
	d.bindPRStore(run, driver.UpRequest{Ref: run, ImageStore: cacheCreds(cacheToken, true)})
	boot(t, d, run, build)
	got = docker.builds[len(docker.builds)-1]
	if got.StateDir == "" {
		t.Fatal("the Run did not build on an overlay of the state: the test no longer proves the overlay's decision")
	}
	// The Run's builder holds no grant: it reads the state through the overlay and nothing from the registry.
	if seedRef == "" || got.RemoteCacheFrom != "" || got.RemoteCacheTo != "" || got.DockerConfig != "" {
		t.Fatalf("a Run on the overlay: import %q (the setup exported to %q), export %q, config %q", got.RemoteCacheFrom, seedRef, got.RemoteCacheTo, got.DockerConfig)
	}
}

// The goal: the words of the import. A hit needs a step that BuildKit took from a cache; a manifest that was not
// there is not_found; one that could not be read, or a builder that printed nothing of it, is an error; no import
// attached is off.
func TestImportedWord(t *testing.T) {
	cases := []struct {
		name          string
		attached      bool
		out           buildprogress.ImportOutcome
		cached, steps int
		want          string
	}{
		{"no import attached", false, buildprogress.ImportNone, 3, 5, cacheImportOff},
		{"attached, a layer came from the cache", true, buildprogress.ImportRead, 2, 5, cacheImportHit},
		{"attached, the registry has no manifest", true, buildprogress.ImportNotFound, 0, 5, cacheImportNotFound},
		{"not found even though the state's layers were cached", true, buildprogress.ImportNotFound, 4, 5, cacheImportNotFound},
		{"attached, the registry refused it", true, buildprogress.ImportFailed, 0, 5, cacheImportError},
		{"attached, manifest read, no layer used", true, buildprogress.ImportRead, 0, 5, cacheImportNotFound},
		{"attached, the builder printed no import step", true, buildprogress.ImportNone, 0, 5, cacheImportError},
		{"attached, the builder printed nothing at all", true, buildprogress.ImportNone, 0, 0, cacheImportError},
	}
	for _, c := range cases {
		if got := importedWord(c.attached, c.out, c.cached, c.steps); got != c.want {
			t.Errorf("%s: %s, want %s", c.name, got, c.want)
		}
	}
}

// buildCacheOutput is BuildKit's progress of a 2-layer build, shaped as recorded from a real one (buildprogress/testdata).
func buildCacheOutput(importLines, exportLines []string) []string {
	out := []string{"#1 [internal] load build definition from Dockerfile", "#1 DONE 0.1s"}
	out = append(out, importLines...)
	out = append(out, "#4 [1/2] COPY a.txt /a.txt", "#4 CACHED", "#5 [2/2] COPY b.txt /b.txt", "#5 CACHED")
	return append(out, exportLines...)
}

var (
	importMissLines = []string{
		"#3 importing cache manifest from store.example:5000/kodus-ci/o-aaa/e-bbb/cache:s-1",
		"#3 ERROR: failed to configure registry cache importer: store.example:5000/kodus-ci/o-aaa/e-bbb/cache:s-1: not found",
	}
	importHitLines = []string{
		"#3 importing cache manifest from store.example:5000/kodus-ci/o-aaa/e-bbb/cache:s-1",
		"#3 inferred cache manifest type: application/vnd.oci.image.manifest.v1+json done", "#3 DONE 0.0s",
	}
	// What BuildKit prints when its export, run with ignore-error, lost the layers: the same lines as a good one.
	exportDoneLines = []string{
		"#8 exporting cache to registry", "#8 writing layer sha256:41e7 done",
		"#8 writing cache image manifest sha256:4600c52afc4570ade80c91019f2792fd98baa87e2b52ed8cc8a12309256a70f7 done", "#8 DONE 0.6s",
	}
)

// The goal: a seeding setup whose BuildKit says "writing cache image manifest ... done" but whose registry holds no
// manifest reports exported=failed, and the build still succeeds (a cache problem never fails a build). With the
// manifest there it says landed. The registry is asked for the exact reference the build exported to, with the
// grant's token, and the token is in no log.
func TestTheSeedingBuildVerifiesItsExportInTheRegistry(t *testing.T) {
	for _, tc := range []struct {
		name    string
		answer  error
		want    string
		warning bool
	}{
		{"the manifest is there", nil, cacheExportLanded, false},
		{"BuildKit said done and the registry has nothing", dockercli.ErrNoCacheManifest, cacheExportFailed, true},
		{"the registry cannot be read", errors.New("dial tcp: connection refused"), cacheExportFailed, true},
	} {
		d, docker := bakeDriver(t)
		var logs bytes.Buffer
		d.cfg.Log = slog.New(slog.NewJSONHandler(&logs, nil))
		var askedRef, askedToken string
		var askedInsecure bool
		d.cacheManifest = func(_ context.Context, ref string, insecure bool, token string) (string, error) {
			askedRef, askedInsecure, askedToken = ref, insecure, token
			return "sha256:cafe", tc.answer
		}
		docker.buildOutput = buildCacheOutput(importMissLines, exportDoneLines)
		ref := machine("claim-seed", bakeEnv)
		asSetup(d, ref, true)
		d.bindPRStore(ref, driver.UpRequest{Ref: ref, ImageStore: cacheCreds(cacheToken, true)})
		_, steps, err := d.build(context.Background(), ref, []sandbox.Build{{Service: "api", Context: project(t), Dockerfile: "Dockerfile"}}, "net", "resolv", bakeSubnet, nil, nil)
		if err != nil {
			t.Fatalf("%s: a cache problem failed the build: %v", tc.name, err)
		}
		built := docker.builds[len(docker.builds)-1]
		if askedRef != built.RemoteCacheTo || askedRef == "" || askedToken != cacheToken || askedInsecure {
			t.Fatalf("%s: asked ref %q (exported to %q) token-matches %v insecure %v", tc.name, askedRef, built.RemoteCacheTo, askedToken == cacheToken, askedInsecure)
		}
		if len(steps.Cache) != 1 || steps.Cache[0].Service != "api" || steps.Cache[0].Exported != tc.want ||
			steps.Cache[0].Input != cacheInputStateSeed && steps.Cache[0].Input != cacheInputCold {
			t.Fatalf("%s: cache report %+v, want exported %s", tc.name, steps.Cache, tc.want)
		}
		if strings.Contains(logs.String(), cacheToken) {
			t.Fatalf("%s: the token is in the logs", tc.name)
		}
		if got := strings.Contains(logs.String(), "build.cache.export.missing"); got != tc.warning {
			t.Fatalf("%s: export.missing logged = %v, want %v", tc.name, got, tc.warning)
		}
	}
}

// The goal: the report says import and input per service: a seeding setup with a read-only grant whose registry has
// no cache says not_found and exported off and never asks the registry for a manifest; the same with a cache says
// hit; a build with no grant says off both ways.
func TestTheBuildReportSaysWhatTheImportFound(t *testing.T) {
	cases := []struct {
		name     string
		creds    *driver.StoreCreds
		output   []string
		imported string
	}{
		{"miss", cacheCreds(cacheToken, false), buildCacheOutput(importMissLines, nil), cacheImportNotFound},
		{"hit", cacheCreds(cacheToken, false), buildCacheOutput(importHitLines, nil), cacheImportHit},
		{"no grant", nil, buildCacheOutput(nil, nil), cacheImportOff},
	}
	for _, c := range cases {
		// A driver per case: a setup's build leaves the environment an exported cache the next one would start from.
		d, docker := bakeDriver(t)
		d.cacheManifest = func(context.Context, string, bool, string) (string, error) {
			t.Error("a build that exports nothing asked the registry for a manifest")
			return "", nil
		}
		docker.buildOutput = c.output
		ref := machine("claim-"+strings.ReplaceAll(c.name, " ", "-"), bakeEnv)
		// The import is a seeding setup's alone (cache_grant.go builderGrantOf); a read-only grant exports nothing.
		asSetup(d, ref, true)
		d.bindPRStore(ref, driver.UpRequest{Ref: ref, ImageStore: c.creds})
		_, steps, err := d.build(context.Background(), ref, []sandbox.Build{{Service: "api", Context: project(t), Dockerfile: "Dockerfile"}}, "net", "resolv", bakeSubnet, nil, nil)
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if len(steps.Cache) != 1 || steps.Cache[0].Imported != c.imported || steps.Cache[0].Exported != cacheExportOff || steps.Cache[0].Input != cacheInputCold {
			t.Fatalf("%s: %+v, want imported %s, exported off, input cold", c.name, steps.Cache, c.imported)
		}
	}
}

// The goal: a build that fails never says its export landed, and a failed build's export is not asked of the registry.
func TestAFailedSeedingBuildSaysItsExportFailed(t *testing.T) {
	d, docker := bakeDriver(t)
	d.cacheManifest = func(context.Context, string, bool, string) (string, error) {
		t.Error("asked the registry for the manifest of a build that failed")
		return "", nil
	}
	docker.buildErr = errors.New("exit status 1")
	docker.buildOutput = []string{"#4 [1/2] RUN false", "#4 ERROR: process \"/bin/sh -c false\" did not complete successfully: exit code: 1"}
	ref := machine("claim-fail", bakeEnv)
	asSetup(d, ref, true)
	d.bindPRStore(ref, driver.UpRequest{Ref: ref, ImageStore: cacheCreds(cacheToken, true)})
	_, steps, err := d.build(context.Background(), ref, []sandbox.Build{{Service: "api", Context: project(t), Dockerfile: "Dockerfile"}}, "net", "resolv", bakeSubnet, nil, nil)
	if err == nil {
		t.Fatal("the build was expected to fail")
	}
	if len(steps.Cache) != 1 || steps.Cache[0].Exported != cacheExportFailed {
		t.Fatalf("report of a failed build: %+v", steps.Cache)
	}
}

// The goal: two builds of one service in a boot (a retry) are one entry, the latest.
func TestAddBuildStepsKeepsTheLatestCacheReportOfAService(t *testing.T) {
	var acc driver.BuildSteps
	acc = addBuildSteps(acc, "api", buildprogress.Summary{Cache: &buildprogress.CacheReport{Input: "cold", Imported: "error", Exported: "failed"}})
	acc = addBuildSteps(acc, "web", buildprogress.Summary{Cache: &buildprogress.CacheReport{Input: "cold", Imported: "hit", Exported: "off"}})
	acc = addBuildSteps(acc, "api", buildprogress.Summary{Cache: &buildprogress.CacheReport{Input: "cold", Imported: "hit", Exported: "landed"}})
	acc = addBuildSteps(acc, "db", buildprogress.Summary{})
	if len(acc.Cache) != 2 || acc.Cache[0] != (driver.BuildCache{Service: "api", Input: "cold", Imported: "hit", Exported: "landed"}) || acc.Cache[1].Service != "web" {
		t.Fatalf("%+v", acc.Cache)
	}
}

// The goal: a build's dependency manifests digest and file count ride its cache report into the boot's steps.
func TestAddBuildStepsCarriesTheManifestsDigestOfAService(t *testing.T) {
	acc := addBuildSteps(driver.BuildSteps{}, "api", buildprogress.Summary{Cache: &buildprogress.CacheReport{Input: "cold", Imported: "hit", Exported: "off", Manifests: "0123456789abcdef", ManifestFiles: 7}})
	if len(acc.Cache) != 1 || acc.Cache[0].Manifests != "0123456789abcdef" || acc.Cache[0].ManifestFiles != 7 {
		t.Fatalf("%+v", acc.Cache)
	}
}
