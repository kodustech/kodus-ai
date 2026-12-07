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
# Who: the store's operator, as the break-glass AppRole kodus-runtime-ops-admin
#   (BAO_OPS_ADMIN_DIR with ops-admin-role-id and ops-admin-secret-id; its
#   15-minute token is revoked when the script ends), or with an admin token in
#   BAO_TOKEN (a store without that AppRole). No token, id or value is printed,
#   and none is put on a command line.
# Idempotent: yes. Every write sets the same value again; a secret id that
#   already logs in is left as is. Nothing here reads a secret.
# Kept in step with initialize.hcl by TestApplyRolesMatchesInitialize
#   (apps/runtime-cell/internal/testopenbao).
# Usage: BAO_OPS_ADMIN_DIR=<dir> scripts/runtime/openbao-apply-roles.sh <https://addr:8200> <ca.pem> [ids-dir] [policies-dir]
#   ids-dir holds api-role-id, api-secret-id, hub-role-id, hub-secret-id (as
#   the installer, or scripts/runtime/dev-openbao.sh, writes them).
set -euo pipefail
ADDR="${1:?OpenBao address (https://host:8200)}"
CA="${2:?CA file}"
IDS="${3:-}"
POLICIES="${4:-$(cd "$(dirname "$0")/../.." && pwd)/docker/openbao/policies}"
# shellcheck source=scripts/runtime/openbao-ops-lib.sh
source "$(dirname "$0")/openbao-ops-lib.sh"
bao_admin_login

ok() { [[ "$1" == 200 || "$1" == 204 ]] || { echo "failed: $2 answered $1" >&2; exit 1; }; }
# 400: the path is already in use, which is what enabling it wants.
enabled() { [[ "$1" == 200 || "$1" == 204 || "$1" == 400 ]] || { echo "failed: $2 answered $1" >&2; exit 1; }; }

enabled "$(bao_call POST sys/mounts/runtime-kv '{"type":"kv","description":"Kody Runtime org secrets","options":{"version":"2"}}')" "kv mount"
enabled "$(bao_call POST sys/auth/approle '{"type":"approle"}')" "approle auth"
for p in kodus-runtime-api kodus-runtime-hub; do
  ok "$(bao_call PUT "sys/policies/acl/$p" "{\"policy\": $(json_string <"$POLICIES/$p.hcl")}")" "policy $p"
done
# The same data as initialize.hcl (request "token-role-claim", "role-api", "role-hub").
ok "$(bao_call POST auth/token/roles/runtime-claim '{"orphan":true,"renewable":false,"allowed_policies_glob":["runtime-org-*","runtime-binding-*"],"token_no_default_policy":true,"token_type":"service","token_num_uses":0,"token_explicit_max_ttl":"6h"}')" "token role runtime-claim"
ok "$(bao_call POST auth/approle/role/kodus-runtime-api '{"token_policies":["kodus-runtime-api"],"token_no_default_policy":true,"token_ttl":"1h","token_max_ttl":"4h","secret_id_ttl":"0"}')" "role kodus-runtime-api"
ok "$(bao_call POST auth/approle/role/kodus-runtime-hub '{"token_policies":["kodus-runtime-hub"],"token_no_default_policy":true,"token_ttl":"1h","token_max_ttl":"4h","secret_id_ttl":"0"}')" "role kodus-runtime-hub"

if [[ -n "$IDS" ]]; then
  for who in api hub; do
    role="kodus-runtime-$who"
    role_id="$(tr -d '\n' <"$IDS/$who-role-id")"
    secret_id="$(tr -d '\n' <"$IDS/$who-secret-id")"
    ok "$(bao_call POST "auth/approle/role/$role/role-id" "{\"role_id\":\"$role_id\"}")" "$role role id"
    # A custom secret id cannot be registered twice: one that already logs in stays.
    if [[ "$(bao_call POST auth/approle/login "{\"role_id\":\"$role_id\",\"secret_id\":\"$secret_id\"}" '')" != 200 ]]; then
      ok "$(bao_call POST "auth/approle/role/$role/custom-secret-id" "{\"secret_id\":\"$secret_id\"}")" "$role secret id"
    fi
  done
fi

# The shared injector identity of stores from before the per-claim token: gone (404: it already was).
for target in auth/approle/role/kodus-runtime-injector sys/policies/acl/kodus-runtime-injector; do
  code="$(bao_call DELETE "$target")"
  [[ "$code" == 200 || "$code" == 204 || "$code" == 404 ]] || { echo "failed: delete $target answered $code" >&2; exit 1; }
done
echo "OpenBao roles and policies applied; no value was printed."
