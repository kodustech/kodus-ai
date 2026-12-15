#!/bin/bash
# The cell base build task: entrypoint.sh <template name>
#
# Saves the package in this image as a new agent37 template (never a new
# revision of a name agent37 already holds, never a -dev cell). ECS passes the
# agent37 key as RUNTIME_AGENT37_API_KEY (the fleet's secret); it is written
# to a file on the task's tmpfs and dropped from the environment, and the
# script runs with an empty environment, so nothing a RunTask override sets
# (a proxy, a CA bundle, another key file) reaches it.
set -euo pipefail

[ "$#" -eq 1 ] || { echo "usage: entrypoint.sh <template name>" >&2; exit 2; }
name=$1
# kodus-cell-<release>: the name an agent37 pool's hostClass.agent37.base takes (libs/runtime/fleet/pool.ts).
[[ $name =~ ^kodus-cell-[a-z0-9][a-z0-9-]{0,51}$ ]] || { echo "template name: kodus-cell- and 1 to 52 lowercase letters, digits and hyphens" >&2; exit 2; }
[ -n "${RUNTIME_AGENT37_API_KEY:-}" ] || { echo "RUNTIME_AGENT37_API_KEY is not set (the task's ECS secret)" >&2; exit 1; }

umask 077
dir=$(mktemp -d /tmp/agent37.XXXXXX)
printf '%s' "$RUNTIME_AGENT37_API_KEY" >"$dir/key"
unset RUNTIME_AGENT37_API_KEY

exec env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp TMPDIR=/tmp AGENT37_KEY_FILE="$dir/key" \
  /opt/cell-base/build-cell-base.sh --from-package /opt/cell-base/pkg --name "$name" --new-only
