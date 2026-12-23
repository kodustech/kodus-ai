package gitsource

import (
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/tarball"
)

// A .gitattributes is alone only when the commit touches everything else its
// directory holds. A path that only starts like the directory is not in it.
func TestMarkAloneLooksOnlyInsideTheDirectory(t *testing.T) {
	head := []string{".gitattributes", "lib/.gitattributes", "lib/a.ts", "lib/deep/b.ts", "lib-x/c.ts", "lib.ts", "zoo/.gitattributes", "zoo/z.ts"}
	for name, c := range map[string]struct {
		touched []string
		alone   map[string]bool
	}{
		"everything in it changed": {[]string{"lib/.gitattributes", "lib/a.ts", "lib/deep/b.ts"}, map[string]bool{"lib/.gitattributes": true}},
		"a file below it did not":  {[]string{"lib/.gitattributes", "lib/a.ts"}, map[string]bool{"lib/.gitattributes": false}},
		"the last directory":       {[]string{"zoo/.gitattributes", "zoo/z.ts"}, map[string]bool{"zoo/.gitattributes": true}},
		"the root's never is":      {[]string{".gitattributes"}, map[string]bool{".gitattributes": false}},
	} {
		t.Run(name, func(t *testing.T) {
			var ops []tarball.FileOp
			for _, p := range c.touched {
				ops = append(ops, tarball.FileOp{Path: p})
			}
			markAlone(ops, head)
			for _, op := range ops {
				if op.Alone != c.alone[op.Path] {
					t.Errorf("%s: alone %v", op.Path, op.Alone)
				}
			}
		})
	}
}
