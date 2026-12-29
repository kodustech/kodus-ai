#!/usr/bin/env bash
# Deploy: sets the Kody Runtime control plane images (kodus-infra
# stacks/aws/runtime-control-plane, HCL tfvars) and its release_version.
# Each key must already exist exactly once in the file; nothing is appended.
set -euo pipefail

if [ "$#" -ne 5 ]; then
  echo "Usage: $0 <tfvars-file> <hub-image> <worker-image> <fleet-image> <release-version>" >&2
  exit 2
fi

FILE="$1"

if [ ! -f "$FILE" ]; then
  echo "Error: File not found: $FILE" >&2
  exit 1
fi

node - "$@" <<'NODE'
const fs = require('fs');
const [file, hubImage, workerImage, fleetImage, releaseVersion] = process.argv.slice(2);

const digestPinned = /^[^\s"@]+@sha256:[0-9a-f]{64}$/;
for (const [name, value] of [['hub_image', hubImage], ['worker_image', workerImage], ['fleet_image', fleetImage]]) {
  if (!digestPinned.test(value)) {
    console.error(`ERROR: ${name} must be pinned by digest (<repo>@sha256:<64 hex>), got: ${value}`);
    process.exit(1);
  }
}
if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(releaseVersion)) {
  console.error(`ERROR: invalid release_version: ${releaseVersion}`);
  process.exit(1);
}

let text = fs.readFileSync(file, 'utf8');
const values = {
  hub_image: hubImage,
  worker_image: workerImage,
  fleet_image: fleetImage,
  release_version: releaseVersion,
};

for (const [key, value] of Object.entries(values)) {
  const re = new RegExp(`^([ \\t]*${key}[ \\t]*=[ \\t]*)"[^"\\n]*"`, 'gm');
  const matches = text.match(re) || [];
  if (matches.length !== 1) {
    console.error(`ERROR: expected exactly one "${key} = \\"...\\"" line in ${file}, found ${matches.length}`);
    process.exit(1);
  }
  text = text.replace(re, (_m, prefix) => `${prefix}"${value}"`);
}

fs.writeFileSync(file, text);
console.log('SUCCESS: Runtime control plane images updated.');
NODE
