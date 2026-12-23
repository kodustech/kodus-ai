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
