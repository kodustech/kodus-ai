package recipe

import (
	"fmt"
	"path"
	"slices"
	"strings"
)

// MaxSubmodules is the most submodules one recipe fetches
// (libs/runtime/protocol/recipe.ts RECIPE_MAX_SUBMODULES).
const MaxSubmodules = 16

// NormalizeSubmodulePath is a submodule path as the recipe, .gitmodules and
// the claim compare it: no leading "./", no trailing "/"
// (libs/runtime/protocol/recipe.ts normalizeSubmodulePath).
func NormalizeSubmodulePath(p string) string {
	for strings.HasPrefix(p, "./") {
		p = p[2:]
	}
	return strings.TrimRight(p, "/")
}

// checkSubmodules holds the list to the worker's rules: each a plain path
// inside the repository that is not the root, said once, none inside
// another, at most MaxSubmodules, and the list normalized in place.
func checkSubmodules(r *Recipe) error {
	if len(r.Submodules) > MaxSubmodules {
		return fmt.Errorf("submodules: at most %d", MaxSubmodules)
	}
	seen := make([]string, 0, len(r.Submodules))
	for i, raw := range r.Submodules {
		if raw == "" || len(raw) > 512 {
			return fmt.Errorf("submodules: %q must be a path of 1 to 512 characters", raw)
		}
		p := NormalizeSubmodulePath(raw)
		if insideRepo("submodules", p) != nil || p == "." || path.Clean(p) != p || strings.Contains(p, `\`) {
			return fmt.Errorf("submodules: %q must be a path inside the repo, written plainly (no ., .. or //)", p)
		}
		if slices.Contains(strings.Split(p, "/"), ".git") {
			return fmt.Errorf("submodules: %q names a .git directory", p)
		}
		for _, q := range seen {
			if q == p {
				return fmt.Errorf("submodules: %q twice", p)
			}
			if strings.HasPrefix(p, q+"/") || strings.HasPrefix(q, p+"/") {
				return fmt.Errorf("submodules: %q and %q overlap", p, q)
			}
		}
		seen = append(seen, p)
		r.Submodules[i] = p
	}
	return nil
}
