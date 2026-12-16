#!/usr/bin/env bash
# Waits for the kodus-infra PR of branch PRODUCT_PR_BRANCH to be merged and
# writes merged=true|false to $GITHUB_OUTPUT. A PR closed without merge fails.
# No PR for the branch means the deploy job found nothing to change (infra
# already runs that image): counted as merged.
#
# Env: GH_TOKEN, INFRA_REPO_OWNER, INFRA_REPO_NAME, PRODUCT_PR_BRANCH,
#      WAIT_MINUTES (default 50), FAIL_ON_TIMEOUT (true: a timeout fails).
set -euo pipefail

repo="$INFRA_REPO_OWNER/$INFRA_REPO_NAME"
deadline=$(( $(date +%s) + ${WAIT_MINUTES:-50} * 60 ))
out="${GITHUB_OUTPUT:-/dev/stdout}"

while :; do
  state=$(gh pr list -R "$repo" --head "$PRODUCT_PR_BRANCH" --state all --limit 1 --json state --jq '.[0].state // "NONE"')
  case "$state" in
    MERGED) echo "Product PR ($PRODUCT_PR_BRANCH) merged."; echo "merged=true" >> "$out"; exit 0 ;;
    NONE) echo "No PR for $PRODUCT_PR_BRANCH: nothing was deployed for it."; echo "merged=true" >> "$out"; exit 0 ;;
    CLOSED) echo "::error::Product PR ($PRODUCT_PR_BRANCH) was closed without merge: the Runtime is not deployed."; exit 1 ;;
  esac
  if [ "$(date +%s)" -ge "$deadline" ]; then
    if [ "${FAIL_ON_TIMEOUT:-}" = true ]; then
      echo "::error::Product PR ($PRODUCT_PR_BRANCH) still $state: the Runtime is not deployed."
      exit 1
    fi
    echo "merged=false" >> "$out"
    exit 0
  fi
  echo "$(date -u +%H:%M:%S) product PR $state, waiting..."
  sleep 30
done
