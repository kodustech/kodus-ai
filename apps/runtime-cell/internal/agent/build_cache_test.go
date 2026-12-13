package agent

import (
	"strings"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/agent/claims"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

// The goal: what each service's registry cache did reaches the hub in buildSteps.buildCache, in the protocol's words,
// and only to a hub that accepts buildSteps.
func TestReadyBuildStepsCarryWhatTheBuildCacheDid(t *testing.T) {
	steps := &driver.BuildSteps{Steps: 4, Cached: 2, Cache: []driver.BuildCache{
		{Service: "api", Input: "cold", Imported: "not_found", Exported: "landed"},
		{Service: "web", Input: "state_overlay", Imported: "hit", Exported: "off"},
	}}
	h := newHarness(t, func(c *Config) {
		c.Parts.BootTimes = bootTimes{driver.BootTiming{Kind: "boot", TotalMs: 1000, BuildMs: 900, BuildSteps: steps}}
	})
	h.a.accepts = protocol.Accepted(&protocol.AckBody{Accepts: []string{protocol.FeatureReadyBuildSteps}})
	c := claims.New("claim-1", protocol.ClaimAcquireBody{ImageID: "img-acq", Expose: []protocol.Expose{}}, h.a.log, h.clk.Now())
	r := h.a.readyBody(c)
	got := r.Timing.BuildSteps.BuildCache
	if len(got) != 2 || got[0].Service != "api" || got[0].Input != protocol.ReadyTimingBuildStepsBuildCacheItemInputCold ||
		got[0].Imported != protocol.ReadyTimingBuildStepsBuildCacheItemImportedNotFound || got[0].Exported != protocol.ReadyTimingBuildStepsBuildCacheItemExportedLanded ||
		got[1].Imported != protocol.ReadyTimingBuildStepsBuildCacheItemImportedHit {
		t.Fatalf("buildCache %+v", got)
	}
	r.Observer.ID = "obs-1"
	frame, err := protocol.Encode(protocol.Header{ID: "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b", CellID: "c", ClaimID: "claim-1"}, r)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(frame), `"buildCache":[{"input":"cold","imported":"not_found","exported":"landed","service":"api"}`) {
		t.Fatalf("frame %s", frame)
	}
}

// The goal: a report with a word the protocol does not know is dropped, never sent: the hub's strict decoder would
// refuse the whole claim.ready for it.
func TestReadyBuildStepsDropACacheReportThatIsNotInTheProtocolsWords(t *testing.T) {
	s := driver.BuildSteps{Cache: []driver.BuildCache{
		{Service: "a", Input: "state_seed_remote", Imported: "hit", Exported: "off"},
		{Service: "b", Input: "cold", Imported: "miss", Exported: "off"},
		{Service: "c", Input: "cold", Imported: "hit", Exported: "maybe"},
		{Service: "", Input: "cold", Imported: "hit", Exported: "off"},
		{Service: "ok", Input: "none", Imported: "off", Exported: "off"},
	}}
	got := readyBuildSteps(s, false).BuildCache
	if len(got) != 1 || got[0].Service != "ok" {
		t.Fatalf("%+v", got)
	}
	for i := 0; i < 100; i++ {
		s.Cache = append(s.Cache, driver.BuildCache{Service: "svc", Input: "cold", Imported: "off", Exported: "off"})
	}
	if n := len(readyBuildSteps(s, false).BuildCache); n != maxReadyBuildCache {
		t.Fatalf("%d entries, want at most %d", n, maxReadyBuildCache)
	}
}

// The goal: the dependency manifests' digest of a build reaches the hub only when it accepts buildManifests, and a
// digest that is not 16 lowercase hex characters is left out rather than make the hub refuse the claim.ready.
func TestReadyBuildStepsCarryTheManifestsDigestOnlyToAHubThatAcceptsIt(t *testing.T) {
	s := driver.BuildSteps{Cache: []driver.BuildCache{
		{Service: "api", Input: "cold", Imported: "hit", Exported: "off", Manifests: "0123456789abcdef", ManifestFiles: 7},
		{Service: "web", Input: "cold", Imported: "hit", Exported: "off", Manifests: "0123456789ABCDEF", ManifestFiles: 3},
		{Service: "worker", Input: "cold", Imported: "hit", Exported: "off"},
	}}
	with := readyBuildSteps(s, true).BuildCache
	if len(with) != 3 || with[0].Manifests == nil || *with[0].Manifests != "0123456789abcdef" || *with[0].ManifestFiles != 7 {
		t.Fatalf("accepted: %+v", with)
	}
	if with[1].Manifests != nil || with[1].ManifestFiles != nil || with[2].Manifests != nil {
		t.Fatalf("a bad or missing digest is sent: %+v", with)
	}
	for _, c := range readyBuildSteps(s, false).BuildCache {
		if c.Manifests != nil || c.ManifestFiles != nil {
			t.Fatalf("a hub that does not accept it got %+v", c)
		}
	}
	h := newHarness(t, func(c *Config) {
		c.Parts.BootTimes = bootTimes{driver.BootTiming{Kind: "boot", TotalMs: 1000, BuildMs: 900, BuildSteps: &s}}
	})
	for _, accepts := range []bool{false, true} {
		h.a.accepts = map[string]bool{protocol.FeatureReadyBuildSteps: true, protocol.FeatureBuildManifests: accepts}
		c := claims.New("claim-1", protocol.ClaimAcquireBody{ImageID: "img-acq", Expose: []protocol.Expose{}}, h.a.log, h.clk.Now())
		if got := h.a.readyBody(c).Timing.BuildSteps.BuildCache[0].Manifests != nil; got != accepts {
			t.Fatalf("accepts=%v: manifests sent=%v", accepts, got)
		}
	}
}
