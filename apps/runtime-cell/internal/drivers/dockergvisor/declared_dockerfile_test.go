package dockergvisor

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/compose/sandbox"
)

// The build reads a copy of the context's Dockerfile with the mirror's args declared; the checkout stays as it is, the
// project's own args are not redeclared, and a Dockerfile outside the context is never read.
func TestTheBuildReadsTheDockerfileWithTheMirrorsArgsDeclared(t *testing.T) {
	ctx := t.TempDir()
	if err := os.MkdirAll(filepath.Join(ctx, "docker"), 0o755); err != nil {
		t.Fatal(err)
	}
	orig := "FROM node:22\nRUN npm ci && npx prisma generate\n"
	if err := os.WriteFile(filepath.Join(ctx, "docker", "api.Dockerfile"), []byte(orig), 0o644); err != nil {
		t.Fatal(err)
	}
	out := filepath.Join(t.TempDir(), "api")
	b := sandbox.Build{Service: "api", Context: ctx, Dockerfile: "docker/api.Dockerfile", Args: map[string]string{"NODE_ENV": "test"}}
	dir, err := declaredDockerfile(b, map[string]string{"NODE_ENV": "test", "PRISMA_ENGINES_MIRROR": "http://m/artifacts/prisma"}, out)
	if err != nil || dir != out+dockerfileSuffix {
		t.Fatalf("dir %q err %v", dir, err)
	}
	got, _ := os.ReadFile(filepath.Join(dir, "api.Dockerfile"))
	if !strings.Contains(string(got), "FROM node:22\nARG PRISMA_ENGINES_MIRROR\n") || strings.Contains(string(got), "ARG NODE_ENV") {
		t.Fatalf("%s", got)
	}
	if still, _ := os.ReadFile(filepath.Join(ctx, "docker", "api.Dockerfile")); string(still) != orig {
		t.Fatal("the checkout's Dockerfile changed")
	}
	if dir, _ := declaredDockerfile(sandbox.Build{Service: "x", Context: ctx, Dockerfile: "../etc/Dockerfile"}, map[string]string{"CI": "true"}, out); dir != "" {
		t.Fatal("a Dockerfile outside the context was read")
	}
}

// BuildKit reads "<Dockerfile>.dockerignore" beside the Dockerfile it is
// given: the copy with the mirror's args lost it, so every build of a recipe
// with one sent its whole repository and rebuilt on files it ignores (prod
// 2026-12-22, since 2026-11-24).
func TestDeclaredDockerfileKeepsItsIgnoreFile(t *testing.T) {
	ctx, out := t.TempDir(), filepath.Join(t.TempDir(), "out")
	if err := os.MkdirAll(filepath.Join(ctx, ".kodus"), 0o755); err != nil {
		t.Fatal(err)
	}
	write := func(name, text string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(ctx, name), []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write(".kodus/Dockerfile.app", "FROM node:22\nCOPY . .\n")
	b := sandbox.Build{Service: "app", Context: ctx, Dockerfile: ".kodus/Dockerfile.app"}
	args := map[string]string{"PRISMA_ENGINES_MIRROR": "http://mirror"}

	dir, err := declaredDockerfile(b, args, out)
	if err != nil || dir == "" {
		t.Fatalf("no ignore file: %q %v", dir, err)
	}
	if _, err := os.Stat(filepath.Join(dir, "Dockerfile.app.dockerignore")); !os.IsNotExist(err) {
		t.Fatalf("an ignore file the project has not: %v", err)
	}

	write(".kodus/Dockerfile.app.dockerignore", "**/__tests__\n")
	if dir, err = declaredDockerfile(b, args, out); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(filepath.Join(dir, "Dockerfile.app.dockerignore")); err != nil || string(got) != "**/__tests__\n" {
		t.Fatalf("the ignore file beside the copy: %q %v", got, err)
	}

	// An empty one still stands: it says the context's own .dockerignore is not read.
	write(".kodus/Dockerfile.app.dockerignore", "")
	if dir, err = declaredDockerfile(b, args, out); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, "Dockerfile.app.dockerignore")); err != nil {
		t.Fatalf("an empty ignore file was dropped: %v", err)
	}

	// Linked: what it holds is BuildKit's to resolve, from the context.
	if err := os.Remove(filepath.Join(ctx, ".kodus", "Dockerfile.app.dockerignore")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("../elsewhere", filepath.Join(ctx, ".kodus", "Dockerfile.app.dockerignore")); err != nil {
		t.Fatal(err)
	}
	if dir, err = declaredDockerfile(b, args, out); err != nil || dir != "" {
		t.Fatalf("a linked ignore file: %q %v", dir, err)
	}
}
