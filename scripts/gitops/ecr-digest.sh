#!/usr/bin/env bash
# Prints the digest (sha256:...) the registry holds for <image>:<tag>, or
# nothing when the registry says the tag is not there. Any other error
# (denied, throttled, no login) exits non-zero, so a caller never takes a
# failed lookup for a missing image. Reads the registry with the docker login
# the workflow already has (aws-actions/amazon-ecr-login): no extra IAM action.
#
#   ecr-digest.sh <registry>/<repository> <tag>
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "Usage: $0 <registry>/<repository> <tag>" >&2
  exit 2
fi

if out=$(docker buildx imagetools inspect "$1:$2" --format '{{json .Manifest}}' 2>&1); then
  digest=$(jq -r '.digest // empty' <<<"$out" 2>/dev/null || true)
  if ! grep -Eq '^sha256:[0-9a-f]{64}$' <<<"$digest"; then
    echo "Unexpected manifest for $1:$2: $out" >&2
    exit 1
  fi
  echo "$digest"
elif ! grep -q ': not found$' <<<"$out"; then
  echo "Could not read $1:$2: $out" >&2
  exit 1
fi
