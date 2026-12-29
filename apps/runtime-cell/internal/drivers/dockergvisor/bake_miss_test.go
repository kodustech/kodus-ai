package dockergvisor

import (
	"bytes"
	"context"
	"log/slog"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/buildfingerprint"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/compose/sandbox"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
)

// bakedEnvironment bakes one api image and returns its generation id.
func bakedEnvironment(t *testing.T, d *Driver, dir string) string {
	t.Helper()
	setup := machine("claim-setup", bakeEnv)
	boot(t, d, setup, sandbox.Build{Service: "api", Context: dir, Dockerfile: "Dockerfile"})
	if err := d.PinBakeSource(t.Context(), setup); err != nil {
		t.Fatal(err)
	}
	image, err := d.Bake(context.Background(), bakeSpec(setup))
	if err != nil {
		t.Fatal(err)
	}
	return image.ImageID
}

func missBoot(t *testing.T, d *Driver, ref driver.MachineRef, dir string) ([]driver.BootPhase, string) {
	t.Helper()
	var logs bytes.Buffer
	d.cfg.Log = slog.New(slog.NewJSONHandler(&logs, nil))
	_, steps, err := d.build(context.Background(), ref, []sandbox.Build{{Service: "api", Context: dir, Dockerfile: "Dockerfile"}}, "net", "resolv", bakeSubnet, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	return steps.Phases, logs.String()
}

// A claim pinned to a generation that holds no image of this build's fingerprint says so: the reason, the generation, the
// fingerprint and how many the generation holds, and a phase carries it to the hub. A claim that takes the bake says nothing.
func TestABaseClaimWhoseFingerprintIsNotInItsGenerationLogsTheMiss(t *testing.T) {
	d, _ := bakeDriver(t)
	dir := project(t)
	id := bakedEnvironment(t, d, dir)

	hit := machine("claim-hit", bakeEnv)
	hit.ImageID = id
	phases, logs := missBoot(t, d, hit, dir)
	if strings.Contains(logs, "build.bake.miss") || len(phases) > 0 && strings.HasPrefix(phases[0].Name, PhaseBakeMiss) {
		t.Fatalf("a bake hit reported a miss: %v %s", phases, logs)
	}

	writeFile(t, filepath.Join(dir, "src", "main.go"), "package main // moved\n")
	miss := machine("claim-miss", bakeEnv)
	miss.ImageID = id
	phases, logs = missBoot(t, d, miss, dir)
	fp, err := buildfingerprint.Of(sandbox.Build{Service: "api", Context: dir, Dockerfile: "Dockerfile"}, d.cfg.BuilderImage)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"msg":"build.bake.miss"`, `"reason":"fingerprint_absent"`, `"generation":"` + id + `"`, `"fingerprint":"` + fp[:12] + `"`, `"held":1`, `"service":"api"`} {
		if !strings.Contains(logs, want) {
			t.Fatalf("the miss line lacks %s: %s", want, logs)
		}
	}
	if !phaseNamed(phases, PhaseBakeMiss+BakeMissFingerprintAbsent) {
		t.Fatalf("no phase for the miss: %v", phases)
	}
}

// A claim whose image is not a generation pin (the hub named none) never looked at a bake: no_generation, with what it was given.
func TestABaseClaimWithNoGenerationLogsNoGeneration(t *testing.T) {
	d, _ := bakeDriver(t)
	dir := project(t)
	ref := machine("claim-latest", bakeEnv)
	ref.ImageID = "latest"
	phases, logs := missBoot(t, d, ref, dir)
	if !strings.Contains(logs, `"reason":"no_generation"`) || !strings.Contains(logs, `"image":"latest"`) || !phaseNamed(phases, PhaseBakeMiss+BakeMissNoGeneration) {
		t.Fatalf("phases %v, logs %s", phases, logs)
	}
}

// A setup claim is what the bake is made of: it never reports a miss.
func TestASetupClaimReportsNoBakeMiss(t *testing.T) {
	d, _ := bakeDriver(t)
	ref := machine("claim-setup2", bakeEnv)
	d.machineLocked(ref.MachineID).setup = true
	phases, logs := missBoot(t, d, ref, project(t))
	if strings.Contains(logs, "build.bake.miss") || phaseNamed(phases, PhaseBakeMiss+BakeMissNoGeneration) {
		t.Fatalf("%v %s", phases, logs)
	}
}

// The seal's keep says what each generation holds (its id, whether it is current, how many fingerprints and the short ones), so
// the template built by adopting a setup host and the one built the old way can be compared line by line.
func TestSealKeepLogsTheFingerprintsEachGenerationHolds(t *testing.T) {
	d, _ := bakeDriver(t)
	dir := project(t)
	id := bakedEnvironment(t, d, dir)
	var logs bytes.Buffer
	d.cfg.Log = slog.New(slog.NewJSONHandler(&logs, nil))
	if _, err := d.KeepBakeImages(context.Background()); err != nil {
		t.Fatal(err)
	}
	fp, err := buildfingerprint.Of(sandbox.Build{Service: "api", Context: dir, Dockerfile: "Dockerfile"}, d.cfg.BuilderImage)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"msg":"bake.generation.held"`, `"generation":"` + id + `"`, `"current":true`, `"images":1`, `"fingerprints":["` + fp[:12] + `"]`} {
		if !strings.Contains(logs.String(), want) {
			t.Fatalf("lacks %s: %s", want, logs.String())
		}
	}
}
