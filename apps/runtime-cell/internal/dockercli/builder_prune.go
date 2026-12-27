package dockercli

import (
	"fmt"
	"strings"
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

// builderPruneSeconds bounds the prune: the build already has its image.
const builderPruneSeconds = 300

// builderPruneScript is the wrapper: after a build that ends well, records go
// one at a time, the longest unused (or, never used, the oldest) first, until
// the state is within keep, a keepStorage value. BuildKit refuses to delete a
// layer another one stands on, so a pass repeats while the last one freed
// something. A prune that fails changes nothing of the build's result.
func builderPruneScript(keep string) string {
	bytes := strings.NewReplacer("TB", "000000000000", "GB", "000000000", "MB", "000000").Replace(keep)
	return fmt.Sprintf(`# Brings the state a build leaves under its cap (dockercli/builder_prune.go).
buildctl "$@"; s=$?
[ "$s" = 0 ] && [ "${2:-}" = build ] || exit "$s"
end=$(($(date +%%s) + %[1]d))
all=$(timeout %[1]d buildctl "$1" du --format '{{range .}}{{.ID}} {{.Size}} {{.CreatedAt.Unix}} {{with .LastUsedAt}}{{.Unix}}{{end}}{{"\n"}}{{end}}' 2>/dev/null) || exit 0
over=$(echo "$all" | awk '{t += $2} END {printf "%%.0f", t - %[2]s}')
ids=$(echo "$all" | awk 'NF > 2 {print ($4 > $3 ? $4 : $3), $1}' | sort -n | awk '{print $2}')
freed=1
while [ "$over" -gt 0 ] && [ "$freed" -gt 0 ]; do
  freed=0
  for id in $ids; do
    [ "$over" -gt 0 ] && [ "$(date +%%s)" -lt "$end" ] || exit 0
    n=$(timeout 120 buildctl "$1" prune --filter "id==$id" --format '{{.Size}}' 2>/dev/null | awk '{t += $1} END {printf "%%.0f", t}')
    over=$((over - n)); freed=$((freed + n))
  done
done
exit 0
`, builderPruneSeconds, bytes)
}
