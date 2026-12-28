package tarball

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// A commit whose archive an extraction would refuse for its size is refused
// as a delta too, before its files are written.
func TestADeltaIsHeldToTheLimitsOfAnExtraction(t *testing.T) {
	body := strings.Repeat("x", 100)
	diff := func(paths ...string) *Difference {
		d := &Difference{Blobs: func(_ context.Context, each func(string, int64, io.Reader) error) error {
			return each("b", int64(len(body)), strings.NewReader(body))
		}}
		for _, p := range paths {
			d.Ops = append(d.Ops, FileOp{Path: p, Blob: "b", Mode: 0o644})
		}
		return d
	}
	base := Stats{Files: 3, Dirs: 1, Bytes: 500}
	for name, tc := range map[string]struct {
		d      *Difference
		lim    Limits
		reason string
	}{
		"fits":                    {diff("n/a", "n/b"), Limits{MaxFiles: 7, MaxTotal: 700, MaxFileBytes: 100}, ""},
		"one entry too many":      {diff("n/a", "n/b"), Limits{MaxFiles: 6, MaxTotal: 700, MaxFileBytes: 100}, "too many entries"},
		"a file too large":        {diff("a"), Limits{MaxFiles: 9, MaxTotal: 700, MaxFileBytes: 99}, "archive too large"},
		"a tree too large":        {diff("a"), Limits{MaxFiles: 9, MaxTotal: 599, MaxFileBytes: 100}, "archive too large"},
		"a blob written two ways": {diff("a", "b"), Limits{MaxFiles: 9, MaxTotal: 699, MaxFileBytes: 100}, "archive too large"},
	} {
		t.Run(name, func(t *testing.T) {
			dest := t.TempDir()
			err := applyDifference(context.Background(), dest, tc.d, base, tc.lim)
			var refused *RefusedError
			if tc.reason == "" {
				if err != nil {
					t.Fatal(err)
				}
				return
			}
			if !errors.As(err, &refused) || refused.Reason != tc.reason {
				t.Fatalf("got %v, want %s", err, tc.reason)
			}
			for _, op := range tc.d.Ops {
				if _, err := os.Stat(filepath.Join(dest, op.Path)); err == nil {
					t.Errorf("%s was written", op.Path)
				}
			}
		})
	}
}

// Threat: a pull request commits a link out of its tree, or turns a directory
// an old link goes through into one, and the cell reads or writes the host
// through it. The delta refuses it, as an extraction does.
func TestADeltaNeverLeavesALinkOutOfTheTree(t *testing.T) {
	for name, tc := range map[string]struct {
		links  map[string]string // new links, path to target
		reason string
	}{
		"inside":                         {map[string]string{"n/in": "../a/f"}, ""},
		"out of the root":                {map[string]string{"n/out": "../../etc/passwd"}, "symlink to a path outside the root"},
		"absolute":                       {map[string]string{"n/abs": "/etc/passwd"}, "symlink to an absolute path"},
		"into .git":                      {map[string]string{"n/git": "../.git/config"}, "symlink into .git"},
		"empty":                          {map[string]string{"n/empty": ""}, "symlink with an empty or too long target"},
		"a target too long":              {map[string]string{"n/long": strings.Repeat("x", maxLinkTarget+1)}, "symlink with an empty or too long target"},
		"an old link turned to lead out": {map[string]string{"p/q": "../a"}, "symlink to a path outside the root"},
	} {
		t.Run(name, func(t *testing.T) {
			dest := t.TempDir()
			if err := os.MkdirAll(filepath.Join(dest, "a"), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dest, "a", "f"), []byte("f"), 0o600); err != nil {
				t.Fatal(err)
			}
			// Inside while p/q is not a link: p/q/../../a/f is a/f.
			if err := os.Symlink("p/q/../../a/f", filepath.Join(dest, "old")); err != nil {
				t.Fatal(err)
			}
			d := &Difference{Blobs: func(_ context.Context, each func(string, int64, io.Reader) error) error {
				for p, target := range tc.links {
					if err := each(p, int64(len(target)), strings.NewReader(target)); err != nil {
						return err
					}
				}
				return nil
			}}
			for p := range tc.links {
				d.Ops = append(d.Ops, FileOp{Path: p, Blob: p, Mode: os.ModeSymlink})
			}
			err := applyDifference(context.Background(), dest, d, Stats{}, DefaultLimits)
			var refused *RefusedError
			if tc.reason == "" {
				if err != nil {
					t.Fatal(err)
				}
				return
			}
			if !errors.As(err, &refused) || refused.Reason != tc.reason {
				t.Fatalf("got %v, want %s", err, tc.reason)
			}
		})
	}
}
