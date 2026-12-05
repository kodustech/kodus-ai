#!/usr/bin/env bash
# One-off for an OpenBao that was self-initialized BEFORE the per-claim token
# change (docker/openbao/config/initialize.hcl only runs on empty storage).
# Applies what the new initialize.hcl does: the hub policy, the runtime-claim
# token role, the hub's AppRole (ids from <dir>/hub-role-id and hub-secret-id,
# written by scripts/runtime/dev-openbao.sh), and removes the shared injector
# AppRole and policy that read every org's secrets.
#
# Needs an admin token in BAO_TOKEN (for example from `bao operator
# generate-root`, revoked afterwards); it is never printed. Nothing here
# reads a secret.
# Usage: BAO_TOKEN=... scripts/runtime/openbao-claim-tokens-migrate.sh <https://addr> <ca.pem> <dir-with-hub-ids> [policies-dir]
set -euo pipefail
ADDR="${1:?OpenBao address (https://host:8200)}"
CA="${2:?CA file}"
DIR="${3:?directory with hub-role-id and hub-secret-id}"
POLICIES="${4:-$(cd "$(dirname "$0")/../.." && pwd)/docker/openbao/policies}"
: "${BAO_TOKEN:?BAO_TOKEN (an admin token) is required}"

call() { # method path [json]
  local method="$1" path="$2" body="${3:-}"
  local args=(-sS --cacert "$CA" -o /dev/null -w '%{http_code}' -X "$method" -H "X-Vault-Token: $BAO_TOKEN")
  [[ -n "$body" ]] && args+=(-H 'Content-Type: application/json' --data "$body")
  curl "${args[@]}" "$ADDR/v1/$path"
}
ok() { [[ "$1" == 200 || "$1" == 204 ]] || { echo "failed: $2 answered $1" >&2; exit 1; }; }
json_string() { python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))'; }

POLICY_TEXT="$(json_string <"$POLICIES/kodus-runtime-hub.hcl")"
ok "$(call PUT sys/policies/acl/kodus-runtime-hub "{\"policy\": $POLICY_TEXT}")" "hub policy"
ok "$(call POST auth/token/roles/runtime-claim '{"orphan":true,"renewable":false,"allowed_policies_glob":["runtime-org-*"],"token_no_default_policy":true,"token_type":"service","token_num_uses":0,"token_explicit_max_ttl":"6h"}')" "token role"
ok "$(call POST auth/approle/role/kodus-runtime-hub '{"token_policies":["kodus-runtime-hub"],"token_no_default_policy":true,"token_ttl":"1h","token_max_ttl":"4h","secret_id_ttl":"0"}')" "hub role"
ROLE_ID="$(tr -d '\n' <"$DIR/hub-role-id")"
SECRET_ID="$(tr -d '\n' <"$DIR/hub-secret-id")"
ok "$(call POST auth/approle/role/kodus-runtime-hub/role-id "{\"role_id\":\"$ROLE_ID\"}")" "hub role id"
ok "$(call POST auth/approle/role/kodus-runtime-hub/custom-secret-id "{\"secret_id\":\"$SECRET_ID\"}")" "hub secret id"
# The shared injector identity: gone (404 means it already was).
for target in auth/approle/role/kodus-runtime-injector sys/policies/acl/kodus-runtime-injector; do
  code="$(call DELETE "$target")"
  [[ "$code" == 200 || "$code" == 204 || "$code" == 404 ]] || { echo "failed: delete $target answered $code" >&2; exit 1; }
done
echo "claim-token setup applied; no value was printed. Restart the cells' injectors without the AppRole files."
