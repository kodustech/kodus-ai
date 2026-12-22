#!/usr/bin/env bash
# Whether a commit's cell differs from the cell the pools run now:
#
#   CELL_PATHS='<paths>' cell-base-pools.sh TFVARS COMMIT
#
# TFVARS is the stack's runtime-control-plane.tfvars on kodus-infra's base branch; its cell_base_template is the
# pools' agent37.base, named kodus-cell-a37-<12-hex cell commit>[-i<installer>] by runtime-cell-base-release.yml.
# CELL_PATHS is what the cell base packs (that workflow's env). Prints, one per line: changed=true|false,
# running=<the pools' cell commit> and template=<the name>, for $GITHUB_OUTPUT.
#
# A hand-made name (kodus-cell-<name> without a cell commit, such as kodus-cell-2-2-24 from before the release workflow)
# says nothing about its cell: it prints changed=true with running empty, so the release builds the canonical template
# of its own cell and moves the pools to it. That happens once; from then on the pools carry a canonical name.
#
# A release is compared with what the pools run, never with the previous release: release N may change the cell before
# its image is applied (the release workflow then stops), and release N+1, with no cell change of its own, still has to
# carry N's cell to the pools.
#
# Anything it cannot read (no file, no single cell_base_template line, no quoted name, a name that is not
# kodus-cell-<name>, a kodus-cell-a37- name that does not parse, a commit this repository does not hold) fails: a release
# is never let through as "unchanged" on a guess.
set -euo pipefail

fail() {
  echo "::error::$*" >&2
  exit 1
}

[ "$#" -eq 2 ] || fail "usage: cell-base-pools.sh TFVARS COMMIT"
tfvars=$1 commit=$2
[ -n "${CELL_PATHS:-}" ] || fail "CELL_PATHS is not set (runtime-cell-base-release.yml env)"
[ -r "$tfvars" ] || fail "$tfvars cannot be read: the pools' cell base is unknown"
n=$(grep -cE '^[[:space:]]*cell_base_template[[:space:]]*=' "$tfvars" || true)
[ "$n" = 1 ] || fail "$tfvars has $n cell_base_template lines, not one: the pools' cell base is unknown"
template=$(sed -nE 's/^[[:space:]]*cell_base_template[[:space:]]*=[[:space:]]*"([^"]*)".*/\1/p' "$tfvars")
[ -n "$template" ] || fail "the cell_base_template line of $tfvars names no template: the pools' cell base is unknown"
[[ $template =~ ^kodus-cell-[a-z0-9][a-z0-9-]{0,51}$ ]] ||
  fail "the pools run '$template', which is not a cell base name (kodus-cell-<name>): the pools' cell base is unknown"
if [[ $template != kodus-cell-a37-* ]]; then
  # Hand-made: its cell is unknown, so the release's cell is taken as different.
  printf 'changed=true\nrunning=\ntemplate=%s\n' "$template"
  exit 0
fi
[[ $template =~ ^kodus-cell-a37-([0-9a-f]{12})(-i[0-9a-f]{9})?$ ]] ||
  fail "the pools run cell base '$template', whose name does not parse as kodus-cell-a37-<12-hex commit>[-i<9-hex installer>]"
short=${BASH_REMATCH[1]}
running=$(git rev-parse --verify -q "$short^{commit}") ||
  fail "the pools' cell commit $short (cell base $template) is not one commit of this repository: run this workflow by hand"
git rev-parse --verify -q "$commit^{commit}" >/dev/null || fail "commit $commit is not in this repository"

# shellcheck disable=SC2086 # CELL_PATHS is a list of paths
if git diff --quiet "$running" "$commit" -- $CELL_PATHS; then changed=false; else changed=true; fi
printf 'changed=%s\nrunning=%s\ntemplate=%s\n' "$changed" "$running" "$template"
