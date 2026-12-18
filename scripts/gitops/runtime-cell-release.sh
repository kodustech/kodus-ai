#!/usr/bin/env bash
# Decisions made before a production build and before saving a template.
set -euo pipefail

case "${1:-}" in
  plan)
    tag=$2
    base=$3
    if [[ ! "$tag" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
      echo "build=false"
      exit 0
    fi
    # Compare with a successful release, so a failed or cancelled build is retried.
    # A release that skipped unchanged inputs is also a valid comparison point.
    if [[ -n "$base" ]]; then
      [[ "$base" =~ ^[0-9a-f]{40}$ ]] || exit 1
      if git diff --quiet "$base" HEAD -- apps/runtime-cell docker/runtime-cell-base \
          scripts/runtime/dev-agent37 libs/runtime/protocol .github/workflows/runtime-cell-base-image.yml; then
        echo "build=false"
        exit 0
      else
        result=$?
        [[ $result == 1 ]] || exit "$result"
      fi
    fi
    echo "build=true"
    ;;
  wait)
    # An absent PR is not proof of deployment. Check the actual pin even on reruns.
    repo=$2
    pr=$3
    branch=$4
    expected=$5
    [[ "$expected" =~ @sha256:[a-f0-9]{64}$ ]] || exit 1
    if [[ -n "$pr" ]]; then
      [[ "$pr" =~ ^[0-9]+$ ]] || exit 1
      deadline=$((SECONDS + 45 * 60))
      while true; do
        state=$(gh api "repos/$repo/pulls/$pr" --jq 'if .merged then "merged" else .state end')
        case "$state" in
          merged) break ;;
          open) [[ $SECONDS -lt $deadline ]] || { echo "::error::Apply still pending. Rerun after merge."; exit 1; } ;;
          *) echo "::error::Infra PR did not merge"; exit 1 ;;
        esac
        sleep 30
      done
    fi
    pin=$(gh api --method GET "repos/$repo/contents/envs/aws/prod/runtime-control-plane.tfvars" \
      -f ref="$branch" -H 'Accept: application/vnd.github.raw+json' |
      awk -F'"' '/^[[:space:]]*cell_base_image[[:space:]]*=/ {print $2}')
    [[ "$pin" == "$expected" ]] || { echo "::error::Production does not pin the release image"; exit 1; }
    ;;
  *) exit 2 ;;
esac
