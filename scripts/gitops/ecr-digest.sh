#!/usr/bin/env bash
# Prints the digest (sha256:...) ECR holds for <repository>:<tag>, or nothing
# when ECR says the tag is not there. Any other error (no ecr:DescribeImages,
# throttling, a wrong repository) exits non-zero, so a caller never takes a
# failed lookup for a missing image.
#
#   ecr-digest.sh <repository> <tag>
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "Usage: $0 <repository> <tag>" >&2
  exit 2
fi

if out=$(aws ecr describe-images --repository-name "$1" --image-ids imageTag="$2" \
  --query 'imageDetails[0].imageDigest' --output text 2>&1); then
  if ! grep -E '^sha256:[0-9a-f]{64}$' <<<"$out"; then
    echo "Unexpected digest for $1:$2: $out" >&2
    exit 1
  fi
elif ! grep -q ImageNotFoundException <<<"$out"; then
  echo "aws ecr describe-images $1:$2 failed: $out" >&2
  exit 1
fi
