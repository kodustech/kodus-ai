package main

import (
	"context"
	"errors"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/lifecycle"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/tlsutil"
)

// Outside -dev the proxy refuses to start with no pinned agent, before it
// opens a listener: its control port would answer any certificate of -ca.
func TestStartRefusesAnUnpinnedControlPortOutsideDev(t *testing.T) {
	err := start(context.Background(), new(lifecycle.Group), slog.Default(), nil, flags{})
	if !errors.Is(err, tlsutil.ErrControlPeerRequired) {
		t.Fatalf("no pin, not dev: %v, want ErrControlPeerRequired", err)
	}
}

// Every launcher of a control-port binary in this repository (the dev
// script, the conformance tests that start the egress binary or container)
// passes the pin, so none needs -dev. A launcher added or left unpinned
// refuses to start on the real host, which an in-process test never shows.
func TestEveryLauncherOfAControlPortBinaryPinsTheAgent(t *testing.T) {
	root := "../.."
	launch := map[string]*regexp.Regexp{
		"egress":   regexp.MustCompile(`-listen-tls`),
		"injector": regexp.MustCompile(`/injector/injector\s|"/injector"|injector\s+-listen\s`),
		"resolver": regexp.MustCompile(`/resolver/resolver\s|"/resolver"`),
	}
	found := map[string]int{}
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if d.Name() == "node_modules" || d.Name() == ".git" {
				return nil
			}
			// The binaries' own tests drive their flags in process.
			if rel, _ := filepath.Rel(root, path); strings.HasPrefix(rel, "cmd/") {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".sh") && !strings.HasSuffix(path, "_test.go") {
			return nil
		}
		b, err := os.ReadFile(path) //nolint:gosec // G122: a test reading this repository's own launchers; the paths are not attacker-controlled
		if err != nil {
			return err
		}
		src := strings.ReplaceAll(string(b), "\\\n", " ")
		for name, re := range launch {
			for _, at := range re.FindAllStringIndex(src, -1) {
				found[name]++
				// The launch: the statement around the marker, up to the next blank line or 1200 bytes.
				from := max(0, at[0]-600)
				to := min(len(src), at[1]+600)
				window := src[from:to]
				if !strings.Contains(window, "agent-cn") && !strings.Contains(window, "agent-spki") && !strings.Contains(window, `"-dev"`) && !strings.Contains(window, " -dev") {
					t.Errorf("%s launches the %s without -agent-cn: %s", path, name, window)
				}
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if found["egress"] == 0 || found["injector"] == 0 {
		t.Fatalf("the scan found no launcher (%v): its markers went stale", found)
	}
}
