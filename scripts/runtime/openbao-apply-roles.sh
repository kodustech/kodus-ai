#!/usr/bin/env bash
# What: applies to an existing OpenBao what docker/openbao/config/initialize.hcl
#   sets up on a new one: the KV v2 mount runtime-kv, the AppRole auth method,
#   the policies kodus-runtime-api and kodus-runtime-hub (from
#   docker/openbao/policies), the token role runtime-claim, the two AppRoles'
#   parameters and, with <ids-dir>, their role ids and secret ids. It also
#   removes the shared injector AppRole and policy of stores from before the
#   per-claim token (they read every org's secrets).
# When: an upgrade that changed a policy or a role (self-initialization runs
#   only on empty storage, so a new initialize.hcl never reaches an existing
#   store); a store initialized before the per-claim token; or a customer's own
#   Vault/OpenBao the Runtime is pointed at.
# Who: the operator of the store, with an admin token in BAO_TOKEN (never
#   printed). A self-initialized store has no root token and no recovery keys,
#   so it has no admin token today: docs/runtime/self-hosted.md "OpenBao:
#   operate it", open decision "break-glass".
# Idempotent: yes. Every write sets the same value again; a secret id that
#   already logs in is left as is. Nothing here reads a secret.
# Kept in step with initialize.hcl by TestApplyRolesMatchesInitialize
#   (apps/runtime-cell/internal/testopenbao).
# Usage: BAO_TOKEN=... scripts/runtime/openbao-apply-roles.sh <https://addr:8200> <ca.pem> [ids-dir] [policies-dir]
#   ids-dir holds api-role-id, api-secret-id, hub-role-id, hub-secret-id (as
#   the installer, or scripts/runtime/dev-openbao.sh, writes them).
set -euo pipefail
ADDR="${1:?OpenBao address (https://host:8200)}"
CA="${2:?CA file}"
IDS="${3:-}"
POLICIES="${4:-$(cd "$(dirname "$0")/../.." && pwd)/docker/openbao/policies}"
: "${BAO_TOKEN:?BAO_TOKEN (an admin token) is required}"

call() { # method path [json] [token]: prints the HTTP status
  local method="$1" path="$2" body="${3:-}" token="${4-$BAO_TOKEN}"
  local args=(-sS -o /dev/null -w '%{http_code}' -X "$method")
  [[ "$ADDR" == https://* ]] && args+=(--cacert "$CA")
  [[ -n "$token" ]] && args+=(-H "X-Vault-Token: $token")
  [[ -n "$body" ]] && args+=(-H 'Content-Type: application/json' --data "$body")
  curl "${args[@]}" "$ADDR/v1/$path"
}
ok() { [[ "$1" == 200 || "$1" == 204 ]] || { echo "failed: $2 answered $1" >&2; exit 1; }; }
# 400: the path is already in use, which is what enabling it wants.
enabled() { [[ "$1" == 200 || "$1" == 204 || "$1" == 400 ]] || { echo "failed: $2 answered $1" >&2; exit 1; }; }
json_string() { python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))'; }

enabled "$(call POST sys/mounts/runtime-kv '{"type":"kv","description":"Kody Runtime org secrets","options":{"version":"2"}}')" "kv mount"
enabled "$(call POST sys/auth/approle '{"type":"approle"}')" "approle auth"
for p in kodus-runtime-api kodus-runtime-hub; do
  ok "$(call PUT "sys/policies/acl/$p" "{\"policy\": $(json_string <"$POLICIES/$p.hcl")}")" "policy $p"
done
# The same data as initialize.hcl (request "token-role-claim", "role-api", "role-hub").
ok "$(call POST auth/token/roles/runtime-claim '{"orphan":true,"renewable":false,"allowed_policies_glob":["runtime-org-*","runtime-binding-*"],"token_no_default_policy":true,"token_type":"service","token_num_uses":0,"token_explicit_max_ttl":"6h"}')" "token role runtime-claim"
ok "$(call POST auth/approle/role/kodus-runtime-api '{"token_policies":["kodus-runtime-api"],"token_no_default_policy":true,"token_ttl":"1h","token_max_ttl":"4h","secret_id_ttl":"0"}')" "role kodus-runtime-api"
ok "$(call POST auth/approle/role/kodus-runtime-hub '{"token_policies":["kodus-runtime-hub"],"token_no_default_policy":true,"token_ttl":"1h","token_max_ttl":"4h","secret_id_ttl":"0"}')" "role kodus-runtime-hub"

if [[ -n "$IDS" ]]; then
  for who in api hub; do
    role="kodus-runtime-$who"
    role_id="$(tr -d '\n' <"$IDS/$who-role-id")"
    secret_id="$(tr -d '\n' <"$IDS/$who-secret-id")"
    ok "$(call POST "auth/approle/role/$role/role-id" "{\"role_id\":\"$role_id\"}")" "$role role id"
    # A custom secret id cannot be registered twice: one that already logs in stays.
    if [[ "$(call POST auth/approle/login "{\"role_id\":\"$role_id\",\"secret_id\":\"$secret_id\"}" '')" != 200 ]]; then
      ok "$(call POST "auth/approle/role/$role/custom-secret-id" "{\"secret_id\":\"$secret_id\"}")" "$role secret id"
    fi
  done
fi

# The shared injector identity of stores from before the per-claim token: gone (404: it already was).
for target in auth/approle/role/kodus-runtime-injector sys/policies/acl/kodus-runtime-injector; do
  code="$(call DELETE "$target")"
  [[ "$code" == 200 || "$code" == 204 || "$code" == 404 ]] || { echo "failed: delete $target answered $code" >&2; exit 1; }
done
echo "OpenBao roles and policies applied; no value was printed."
