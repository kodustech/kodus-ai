#!/usr/bin/env bash
# Deploy: sets one image of a kodus-infra stack (HCL tfvars), pinned by
# digest: openbao_image (stacks/aws/runtime-openbao) or cell_base_image
# (stacks/aws/runtime-control-plane). The key must already exist exactly once
# in the file; nothing is appended.
set -euo pipefail

if [ "$#" -ne 3 ]; then
  echo "Usage: $0 <tfvars-file> <openbao_image|cell_base_image> <image>" >&2
  exit 2
fi

FILE="$1"

case "$2" in
  openbao_image | cell_base_image) ;;
  *) echo "Error: not an image this script sets: $2" >&2; exit 2 ;;
esac

if [ ! -f "$FILE" ]; then
  echo "Error: File not found: $FILE" >&2
  exit 1
fi

node - "$@" <<'NODE'
const fs = require('fs');
const [file, key, image] = process.argv.slice(2);

if (!/^[^\s"@]+@sha256:[0-9a-f]{64}$/.test(image)) {
  console.error(`ERROR: ${key} must be pinned by digest (<repo>@sha256:<64 hex>), got: ${image}`);
  process.exit(1);
}

let text = fs.readFileSync(file, 'utf8');
const re = new RegExp(`^([ \\t]*${key}[ \\t]*=[ \\t]*)"[^"\\n]*"`, 'gm');
const matches = text.match(re) || [];
if (matches.length !== 1) {
  console.error(`ERROR: expected exactly one "${key} = \\"...\\"" line in ${file}, found ${matches.length}`);
  process.exit(1);
}
text = text.replace(re, (_m, prefix) => `${prefix}"${image}"`);

fs.writeFileSync(file, text);
console.log(`SUCCESS: ${key} updated.`);
NODE
