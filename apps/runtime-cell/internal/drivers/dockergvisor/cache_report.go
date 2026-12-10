package dockergvisor

import (
	"context"
	"errors"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/buildprogress"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/dockercli"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/telemetry"
)

// What the registry build cache did in a build, said to the hub with claim.ready (buildSteps.buildCache).
//
// BuildKit cannot be trusted to say it. The export runs with ignore-error=true, so a cache whose layers were cut
// still ends "writing cache image manifest ... done" (2026-12-02: no manifest was written for days), and an import
// that finds nothing prints an ERROR the build goes on from. The cell therefore reads the import from BuildKit's own
// steps (buildprogress.Tracker.CacheImport, CACHED) and asks the registry whether the exported manifest is there.
// Nothing here fails a build.

// The words of the protocol (libs/runtime/protocol buildSteps.buildCache).
const (
	cacheInputCold         = "cold"
	cacheInputStateSeed    = "state_seed"
	cacheInputStateOverlay = "state_overlay"
	cacheInputNone         = "none"

	cacheImportHit      = "hit"
	cacheImportNotFound = "not_found"
	cacheImportError    = "error"
	cacheImportOff      = "off"

	cacheExportLanded = "landed"
	cacheExportFailed = "failed"
	cacheExportOff    = "off"
)

// verifyCacheTimeout bounds the registry's answer to the cell's check of an exported manifest.
const verifyCacheTimeout = 20 * time.Second

// cacheInputWord is a build's cache input (the driver's finer names) in the protocol's. The cell's own local caches
// ("exported", "remote") are none: the registry cache is no part of them.
func cacheInputWord(input string) string {
	switch input {
	case "cold":
		return cacheInputCold
	case "state_seed", "state_seed_exported", "state_seed_remote":
		return cacheInputStateSeed
	case stateOverlay:
		return cacheInputStateOverlay
	default:
		return cacheInputNone
	}
}

// importedWord is how the registry cache's import went. attached: the build had --import-cache. out: what BuildKit
// said of the import step. cached and steps: BuildKit's own count, which a state's layers add to (a hit is then the
// cache's or the state's; the import step's own outcome rules out the first when the import failed).
func importedWord(attached bool, out buildprogress.ImportOutcome, cached, steps int) string {
	switch {
	case !attached:
		return cacheImportOff
	case out == buildprogress.ImportNotFound:
		return cacheImportNotFound
	case out == buildprogress.ImportFailed:
		return cacheImportError
	case cached > 0:
		return cacheImportHit
	case out == buildprogress.ImportNone || steps == 0:
		// Attached, and the builder printed nothing of it.
		return cacheImportError
	default:
		// The manifest was read and no step came from it.
		return cacheImportNotFound
	}
}

// cacheReportOf is what a build's registry cache did.
func cacheReportOf(cacheInput string, run dockercli.BuildRun, s buildprogress.Summary, out buildprogress.ImportOutcome, exported string) *buildprogress.CacheReport {
	return &buildprogress.CacheReport{
		Input:    cacheInputWord(cacheInput),
		Imported: importedWord(run.RemoteCacheFrom != "", out, s.Cached, s.Steps),
		Exported: exported,
	}
}

// verifyCacheExport is whether the build's export landed: the registry holds a manifest at the reference the build
// exported to, read with the claim's grant (its token is never logged). A build with no export attached says off; one
// that failed never exported, and says failed. The registry's own answer is the only proof: BuildKit prints "done"
// either way.
func (d *Driver) verifyCacheExport(ctx context.Context, ref driver.MachineRef, service string, run dockercli.BuildRun, buildErr error) string {
	if run.RemoteCacheTo == "" {
		return cacheExportOff
	}
	if buildErr != nil {
		return cacheExportFailed
	}
	log := d.log().With("machine", ref.MachineID, "service", service, "cacheRef", run.RemoteCacheTo)
	token := ""
	if pr := d.prUseOf(ref.MachineID); pr != nil && pr.creds != nil {
		token = pr.creds.Token()
	}
	check := d.cacheManifest
	if check == nil {
		check = func(ctx context.Context, ref string, insecure bool, token string) (string, error) {
			return dockercli.CacheManifestDigest(ctx, nil, ref, insecure, token)
		}
	}
	vctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), verifyCacheTimeout)
	defer cancel()
	digest, err := check(vctx, run.RemoteCacheTo, run.RemoteCacheInsecure, token)
	if err != nil {
		reason := "unreadable"
		if errors.Is(err, dockercli.ErrNoCacheManifest) {
			reason = "no_manifest"
		}
		// The build went on and its image is fine; the next one starts colder than it should.
		log.Warn("build.cache.export.missing", "reason", reason, "err", firstLine(err))
		return cacheExportFailed
	}
	log.Info("build.cache.export.landed", "digest", digest)
	return cacheExportLanded
}

// logCacheReport says what the build's registry cache did, in one event the hub's numbers can be checked against.
func (d *Driver) logCacheReport(ref driver.MachineRef, service string, r *buildprogress.CacheReport, importErr string) {
	if r == nil {
		return
	}
	attrs := []any{"machine", ref.MachineID, "service", service, "input", r.Input, "imported", r.Imported, "exported", r.Exported}
	if r.Imported == cacheImportError && importErr != "" {
		why, _ := telemetry.Scrub(importErr)
		attrs = append(attrs, "import_err", truncateRunes(why, importErrMax))
	}
	if r.Imported == cacheImportError || r.Exported == cacheExportFailed {
		d.log().Warn("build.cache.report", attrs...)
		return
	}
	d.log().Info("build.cache.report", attrs...)
}

// importErrMax bounds the import failure line build.cache.report carries.
const importErrMax = 400

func truncateRunes(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n])
}
