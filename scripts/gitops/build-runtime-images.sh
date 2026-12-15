#!/usr/bin/env bash
# Builds and pushes the Kody Runtime control plane images (docker-bake.hcl
# targets runtime-hub, runtime-worker, runtime-fleet) and prints, on stdout,
# one "<component>_image=<registry>/<repo>@sha256:<digest>" line per component,
# ready for $GITHUB_OUTPUT and scripts/gitops/update-runtime-tfvars-deploy.sh.
#
#   build-runtime-images.sh <ecr-registry> <tag> <platforms> <hub-repo> <worker-repo> <fleet-repo>
#
# The ECR repositories have immutable tags: a component whose <tag> is already
# there (a rerun of the same commit) is not rebuilt, its pushed digest is used.
# Build logs go to stderr. Needs docker buildx (logged in to the registry) and jq; bake reads
# CACHE_TYPE/CACHE_REF/GITHUB_TOKEN from the environment.
set -euo pipefail

if [ "$#" -ne 6 ]; then
  echo "Usage: $0 <ecr-registry> <tag> <platforms> <hub-repo> <worker-repo> <fleet-repo>" >&2
  exit 2
fi

REGISTRY="$1" TAG="$2" PLATFORMS="$3"
declare -A REPO=([hub]="$4" [worker]="$5" [fleet]="$6")

HERE=$(cd "$(dirname "$0")" && pwd)
pushed_digest() { "$HERE/ecr-digest.sh" "$REGISTRY/$1" "$TAG"; } # empty: the tag is not there; any other error fails

targets=()
for c in hub worker fleet; do
  digest=$(pushed_digest "${REPO[$c]}")
  if [ -n "$digest" ]; then
    echo "runtime-$c: ${REPO[$c]}:$TAG already pushed, not rebuilt" >&2
  else
    targets+=("runtime-$c")
  fi
done

if [ "${#targets[@]}" -gt 0 ]; then
  RUNTIME_HUB_TAGS="$REGISTRY/${REPO[hub]}:$TAG" \
  RUNTIME_WORKER_TAGS="$REGISTRY/${REPO[worker]}:$TAG" \
  RUNTIME_FLEET_TAGS="$REGISTRY/${REPO[fleet]}:$TAG" \
    docker buildx bake -f docker-bake.hcl \
      --set base.args.RELEASE_VERSION="$TAG" \
      --set base.args.API_CLOUD_MODE=true \
      --set "*.platform=$PLATFORMS" \
      --push \
      "${targets[@]}" >&2
fi

# The stack only accepts images pinned by digest: read what ECR holds for <tag>.
for c in hub worker fleet; do
  digest=$(pushed_digest "${REPO[$c]}")
  if [ -z "$digest" ]; then
    echo "Could not resolve the digest of ${REPO[$c]}:$TAG" >&2
    exit 1
  fi
  echo "${c}_image=$REGISTRY/${REPO[$c]}@$digest"
done
