package dockergvisor

import (
	"context"
	"errors"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
)

// F3-01: compose pulled the images of the services the cell did not build,
// on the host's daemon, with the cell's docker config and no bound. Now the
// cell pulls each one itself, within its image bound, before anything of
// the project starts (the golden first boot's partial up included), and
// compose never pulls.
func TestUpPullsTheImagesItDidNotBuildBeforeAnythingStarts(t *testing.T) {
	r := newGoldenRig(t, goldenCompose, goldenRecipe)
	bound := strconv.FormatInt(r.d.maxImageBytes(), 10)
	if _, err := r.d.Up(context.Background(), driver.UpRequest{Ref: r.ref, Compose: r.file, ProjectDir: r.dir}); err != nil {
		t.Fatal(err)
	}
	want := []string{"shop-app " + bound + " here", "pgvector/pgvector:pg16 " + bound + " here"} // by service: app, db
	if !slices.Equal(r.docker.servicePulls, want) {
		t.Fatalf("pulls %v, want %v", r.docker.servicePulls, want)
	}
	for _, doc := range r.docker.rendered {
		for name, s := range doc["services"].(map[string]any) {
			if pp := s.(map[string]any)["pull_policy"]; pp != "never" {
				t.Fatalf("%s may be pulled by compose: pull_policy %v", name, pp)
			}
		}
	}
}

// N10: an image the cell itself runs (pulled with the cell's login, maybe
// private) is pulled anonymously even when the host has it, so a compose
// file runs it only as a registry serves it to anyone.
func TestAServiceNamingOneOfTheCellsImagesIsPulledFresh(t *testing.T) {
	r := newGoldenRig(t, goldenCompose, goldenRecipe, func(c *Config) {
		c.CellImages = []string{"docker.io/pgvector/pgvector@sha256:" + strings.Repeat("b", 64)}
	})
	bound := strconv.FormatInt(r.d.maxImageBytes(), 10)
	if _, err := r.d.Up(context.Background(), driver.UpRequest{Ref: r.ref, Compose: r.file, ProjectDir: r.dir}); err != nil {
		t.Fatal(err)
	}
	want := []string{"shop-app " + bound + " here", "pgvector/pgvector:pg16 " + bound + " fresh"}
	if !slices.Equal(r.docker.servicePulls, want) {
		t.Fatalf("pulls %v, want %v", r.docker.servicePulls, want)
	}
}

func TestAnImagePastTheBoundFailsTheUpBeforeAnythingStarts(t *testing.T) {
	r := newGoldenRig(t, goldenCompose, goldenRecipe)
	r.docker.imageSizes = map[string]int64{"pgvector/pgvector:pg16": r.d.maxImageBytes() + 1}
	_, err := r.d.Up(context.Background(), driver.UpRequest{Ref: r.ref, Compose: r.file, ProjectDir: r.dir})
	if !errors.Is(err, driver.ErrImageTooLarge) {
		t.Fatalf("Up: %v", err)
	}
	if len(r.docker.ups) != 0 {
		t.Fatalf("compose up ran %v", r.docker.ups)
	}
}

// R3-02: with no claim limits each service got the claim's whole memory.
// Its services now share it by role (the database a small cap, the app the
// rest, the sandbox some headroom), so what admission counts bounds them.
func TestWithoutClaimLimitsAClaimsServicesShareItsMemory(t *testing.T) {
	r := newGoldenRig(t, goldenCompose, goldenRecipe, func(c *Config) { c.MemLimit = "4g" })
	if _, err := r.d.Up(context.Background(), driver.UpRequest{Ref: r.ref, Compose: r.file, ProjectDir: r.dir}); err != nil {
		t.Fatal(err)
	}
	doc := r.docker.rendered[0]
	for name, s := range doc["services"].(map[string]any) {
		want := map[string]string{"app": "3174m", "db": "512m"}[name]
		if got := s.(map[string]any)["mem_limit"]; got != want {
			t.Fatalf("%s: mem_limit %v, want %s of the claim's 4g", name, got, want)
		}
	}
	if got := r.d.ClaimMemory(driver.ClaimSize{}); got.ReadyMB != 4096 {
		t.Fatalf("a ready claim is counted at %d MB, under what its services may use", got.ReadyMB)
	}
}

// The threat: Docker merges an image's LABELs into its container's, and the compose check refuses kodus.* only in the
// compose file. A service image with LABEL kodus.machine=<another claim's machine> made SetExpiry and the SQL
// observer find two holders of that machine and refuse the victim's lease; kodus.tool-layers pinned the tool-layer
// GC. It used to start; now Up refuses a service image that carries any of the cell's labels, before anything starts.
func TestAServiceImageCarryingTheCellsLabelsIsRefusedBeforeUp(t *testing.T) {
	for _, label := range []string{"kodus.machine", "kodus.tool-layers", "kodus:cell"} {
		r := newGoldenRig(t, goldenCompose, goldenRecipe)
		r.docker.imageLabels = map[string]map[string]string{"pgvector/pgvector:pg16": {label: "kodus-victim-workload", "org.opencontainers.image.title": "pg"}}
		_, err := r.d.Up(context.Background(), driver.UpRequest{Ref: r.ref, Compose: r.file, ProjectDir: r.dir})
		if !errors.Is(err, driver.ErrWorkloadBoot) || !strings.Contains(err.Error(), "cell's label") {
			t.Fatalf("%s: Up: %v", label, err)
		}
		if len(r.docker.ups) != 0 {
			t.Fatalf("%s: compose up ran %v", label, r.docker.ups)
		}
	}
}

// The threat: the label check read a service image by tag, and compose then ran the same tag from the rendered file.
// Between the two, another pull on the host could move the tag to an image carrying the cell's labels, which
// started unchecked. Now the rendered file names the image the check read (its id), so a tag moved after the check is
// not what runs.
func TestARetaggedImageAfterTheLabelCheckIsNotWhatRuns(t *testing.T) {
	const checked, moved = "sha256:" + "11111111111111111111111111111111" + "11111111111111111111111111111111",
		"sha256:" + "22222222222222222222222222222222" + "22222222222222222222222222222222"
	r := newGoldenRig(t, goldenCompose, goldenRecipe)
	r.docker.mu.Lock()
	if r.docker.imageIDs == nil {
		r.docker.imageIDs = map[string]string{}
	}
	r.docker.imageIDs["pgvector/pgvector:pg16"] = checked
	r.docker.mu.Unlock()
	r.docker.afterLabels = func(m *memDocker) {
		m.mu.Lock()
		defer m.mu.Unlock()
		m.imageIDs["pgvector/pgvector:pg16"] = moved
		m.imageLabels = map[string]map[string]string{"pgvector/pgvector:pg16": {"kodus.machine": "kodus-victim-workload"}}
	}
	if _, err := r.d.Up(context.Background(), driver.UpRequest{Ref: r.ref, Compose: r.file, ProjectDir: r.dir}); err != nil {
		t.Fatalf("Up: %v", err)
	}
	if len(r.docker.ran) == 0 {
		t.Fatal("compose up never ran")
	}
	for i, run := range r.docker.ran {
		if run["db"] != checked {
			t.Fatalf("compose up %d ran db on %s, not the image the label check read (%s)", i, run["db"], checked)
		}
	}
}
