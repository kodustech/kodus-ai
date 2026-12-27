package dockercli

import (
	"fmt"
	"strings"
	"time"
)

// The state a setup's build leaves is saved in its template, so the build
// brings it under the cap itself. BuildKit's GC does not: it runs one second
// after buildkitd starts and one second after a build ends, when this
// builder is already gone, and it deletes first what no later build used,
// which is what the last build just made. A setup that replaced a 13 GB
// install was saved with both copies (35 GB of a 25 GB cap), a pull request
// that installed again ran out of disk, and the next setup's GC deleted the
// new copy and kept the old one.

// builderPruneWrapper is the wrapper RunBuild writes in Out, which
// buildctl-daemonless.sh runs in place of buildctl (its $BUILDCTL).
const builderPruneWrapper = "kodus-buildctl.sh"

// BuilderPruneMax bounds the prune: the build already has its image. It is
// silent, so it ends before the driver's watch takes a builder that prints
// nothing for a hung one (dockergvisor's defaultBuildStallAfter).
const BuilderPruneMax = 4 * time.Minute

// builderPruneScript is the wrapper: after a build that ends well, the longest
// unused records (or, never used, the oldest) go, as many as bring the state
// within keep, a keepStorage value. BuildKit refuses to delete a layer another
// one stands on and does not mark a layer used when only one above it was, so
// a layer counts as used when the last one above it was, and goes after them:
// the first records of that order can go together, and a new install stays
// while an old one is there. What BuildKit still refuses (its own records) is
// made up for with the next ones. A prune that fails changes nothing of the
// build's result.
func builderPruneScript(keep string) string {
	bytes := strings.NewReplacer("TB", "000000000000", "GB", "000000000", "MB", "000000").Replace(keep)
	return fmt.Sprintf(`# Brings the state a build leaves under its cap (dockercli/builder_prune.go).
buildctl "$@"; s=$?
[ "$s" = 0 ] && [ "${2:-}" = build ] || exit "$s"
end=$(($(date +%%s) + %[1]d))
# id, size, created, last used, parents
all=$(timeout %[1]d buildctl "$1" du --format '{{range .}}{{.ID}} {{.Size}} {{.CreatedAt.Unix}} {{with .LastUsedAt}}{{.Unix}}{{else}}0{{end}}{{range .Parents}} {{.}}{{end}}{{"\n"}}{{end}}' 2>/dev/null) || exit 0
over=$(echo "$all" | awk '{t += $2} END {printf "%%.0f", t - %[2]s}')
[ "$over" -gt 0 ] || exit 0
sorted=$(echo "$all" | awk '
  NF > 3 {id[++n] = $1; size[$1] = $2; used[$1] = $4 > $3 ? $4 : $3; above[$1] = 0; for (i = 5; i <= NF; i++) up[n] = up[n] " " $i}
  END {
    for (more = 1; more && rounds++ <= n;) {
      more = 0
      for (k = 1; k <= n; k++) {
        c = split(up[k], p, " ")
        for (i = 1; i <= c; i++) if (p[i] in size) {
          if (used[p[i]] < used[id[k]]) {used[p[i]] = used[id[k]]; more = 1}
          if (above[p[i]] <= above[id[k]]) {above[p[i]] = above[id[k]] + 1; more = 1}
        }
      }
    }
    for (k = 1; k <= n; k++) print used[id[k]], above[id[k]], id[k], size[id[k]]
  }' | sort -n -k1,1 -k2,2)
want=$over asked=
while [ "$over" -gt 0 ]; do
  ids=$(echo "$sorted" | awk -v want="$want" 't < want {t += $4; print "--filter id==" $3}')
  left=$((end - $(date +%%s)))
  [ "$left" -gt 0 ] && [ -n "$ids" ] && [ "$ids" != "$asked" ] || exit 0 # a prune with no filter takes everything
  # shellcheck disable=SC2086 # one word per filter
  n=$(timeout "$left" buildctl "$1" prune $ids --format '{{.Size}}{{"\n"}}' 2>/dev/null | awk '{t += $1} END {printf "%%.0f", t}')
  over=$((over - n)) asked=$ids
  want=$(echo "$sorted" | awk -v want="$want" -v over="$over" 't < want {t += $4} END {printf "%%.0f", t + over}')
done
exit 0
`, int(BuilderPruneMax.Seconds()), bytes)
}
