#!/usr/bin/env bash
# Deploy: sets the Kody Runtime OpenBao image (kodus-infra
# stacks/aws/runtime-openbao, HCL tfvars). The key must already exist exactly
# once in the file; nothing is appended.
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "Usage: $0 <tfvars-file> <openbao-image>" >&2
  exit 2
fi

FILE="$1"

if [ ! -f "$FILE" ]; then
  echo "Error: File not found: $FILE" >&2
  exit 1
fi

node - "$@" <<'NODE'
const fs = require('fs');
const [file, image] = process.argv.slice(2);

if (!/^[^\s"@]+@sha256:[0-9a-f]{64}$/.test(image)) {
  console.error(`ERROR: openbao_image must be pinned by digest (<repo>@sha256:<64 hex>), got: ${image}`);
  process.exit(1);
}

let text = fs.readFileSync(file, 'utf8');
const re = /^([ \t]*openbao_image[ \t]*=[ \t]*)"[^"\n]*"/gm;
const matches = text.match(re) || [];
if (matches.length !== 1) {
  console.error(`ERROR: expected exactly one "openbao_image = \\"...\\"" line in ${file}, found ${matches.length}`);
  process.exit(1);
}
text = text.replace(re, (_m, prefix) => `${prefix}"${image}"`);

fs.writeFileSync(file, text);
console.log('SUCCESS: OpenBao image updated.');
NODE
