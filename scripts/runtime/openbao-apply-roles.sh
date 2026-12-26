#!/usr/bin/env bash
# What: applies to an existing OpenBao what docker/openbao/config/initialize.hcl
#   sets up on a new one: the KV v2 mount runtime-kv, the AppRole auth method,
#   the policies kodus-runtime-api, kodus-runtime-hub and the two static claim
#   policies kodus-runtime-claim-org and kodus-runtime-claim-environment (from
#   docker/openbao/policies), the token role runtime-claim (those two policies
#   alone, its old allowed_policies_glob emptied), the API's and the hub's
#   AppRole parameters and, with <ids-dir>, their role ids and secret ids; and
#   Deep Scan's transit mount deep-scan-transit, policy and AppRole
#   kodus-deep-scan (its ids too, with <ids-dir>). It
#   also removes what stores from before the static claim policies hold: the
#   per-org (runtime-org-*) and per-binding (runtime-binding-*) policies the hub
#   wrote, and the shared injector AppRole and policy (they read every org's
#   secrets).
# When: an upgrade that changed a policy or a role (self-initialization runs
#   only on empty storage, so a new initialize.hcl never reaches an existing
#   store); a store still on the per-org policy model (the hub refuses to start
#   on one: OpenBaoClaimModelOutdatedError); or a customer's own Vault/OpenBao
#   the Runtime is pointed at.
# Who: the store's operator, as the break-glass AppRole kodus-runtime-ops-admin
#   (BAO_OPS_ADMIN_DIR with ops-admin-role-id and ops-admin-secret-id; its
#   15-minute token is revoked when the script ends), or with an admin token in
#   BAO_TOKEN (a store without that AppRole, or whose ops-admin policy predates
#   the static claim policies: ops-admin cannot rewrite its own policy). No
#   token, id or value is printed, and none is put on a command line.
# Idempotent: yes. Every write sets the same value again; a secret id that
#   already logs in is left as is; a second run removes 0 legacy policies.
#   Nothing here reads a secret.
# Kept in step with initialize.hcl by TestApplyRolesMatchesInitialize
#   (apps/runtime-cell/internal/testopenbao).
# Usage: BAO_OPS_ADMIN_DIR=<dir> scripts/runtime/openbao-apply-roles.sh <https://addr:8200> <ca.pem> [ids-dir] [policies-dir]
#   ids-dir holds api-role-id, api-secret-id, hub-role-id, hub-secret-id,
#   deep-scan-role-id, deep-scan-secret-id (as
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
# A store initialized before Deep Scan has an ops-admin policy without its paths, and ops-admin cannot rewrite its own
# policy: said, and the Runtime's part is still applied. An admin token in BAO_TOKEN sets up Deep Scan's.
transit="$(bao_call POST sys/mounts/deep-scan-transit '{"type":"transit","description":"Deep Scan cloud connection signing keys"}')"
deep_scan=1
if [[ "$transit" == 403 ]]; then
  deep_scan=""
  echo "note: this store's ops-admin policy predates Deep Scan; its signing keys and role were not set up. Run again with an admin token in BAO_TOKEN" >&2
else enabled "$transit" "transit mount"; fi
# One version per secret: a replaced value is gone at that secret's next write. A store initialized before the
# ops-admin policy named runtime-kv/config answers 403 (that policy is set at the first start and nothing here can
# change it): said, and the rest is still applied. Such a store keeps OpenBao's 10 versions per secret.
# A KV v2 mount answers "invalid request" until its upgrade ends (initialize.hcl allows that failure), so a mount made
# just above is asked again for a few seconds.
for _ in 1 2 3 4 5 6 7 8 9 10; do
  kv_versions="$(bao_call POST runtime-kv/config '{"max_versions":1}')"
  [[ "$kv_versions" == 400 ]] || break
  sleep 1
done
if [[ "$kv_versions" == 403 ]]; then echo "note: this store's ops-admin policy cannot set runtime-kv/config; it keeps 10 versions per secret" >&2
else ok "$kv_versions" "kv versions"; fi
enabled "$(bao_call POST sys/auth/approle '{"type":"approle"}')" "approle auth"
for p in kodus-runtime-api kodus-runtime-hub kodus-runtime-claim-org kodus-runtime-claim-environment ${deep_scan:+kodus-deep-scan}; do
  ok "$(bao_call PUT "sys/policies/acl/$p" "{\"policy\": $(json_string <"$POLICIES/$p.hcl")}")" "policy $p"
done
# A token role update keeps the fields it is not given: the per-org model's
# glob (runtime-org-*, runtime-binding-*) is emptied first, on its own.
ok "$(bao_call POST auth/token/roles/runtime-claim '{"allowed_policies_glob":[]}')" "token role runtime-claim glob"
# The same data as initialize.hcl (request "token-role-claim", "role-api", "role-hub").
ok "$(bao_call POST auth/token/roles/runtime-claim '{"orphan":true,"renewable":false,"allowed_policies":["kodus-runtime-claim-org","kodus-runtime-claim-environment"],"allowed_entity_aliases":["runtime-claim-*"],"token_no_default_policy":true,"token_type":"service","token_num_uses":0,"token_explicit_max_ttl":"6h"}')" "token role runtime-claim"
ok "$(bao_call POST auth/approle/role/kodus-runtime-api '{"token_policies":["kodus-runtime-api"],"token_no_default_policy":true,"token_ttl":"1h","token_max_ttl":"4h","secret_id_ttl":"0"}')" "role kodus-runtime-api"
ok "$(bao_call POST auth/approle/role/kodus-runtime-hub '{"token_policies":["kodus-runtime-hub"],"token_no_default_policy":true,"token_ttl":"1h","token_max_ttl":"4h","secret_id_ttl":"0"}')" "role kodus-runtime-hub"
if [[ -n "$deep_scan" ]]; then
  ok "$(bao_call POST auth/approle/role/kodus-deep-scan '{"token_policies":["kodus-deep-scan"],"token_no_default_policy":true,"token_ttl":"1h","token_max_ttl":"4h","secret_id_ttl":"0"}')" "role kodus-deep-scan"
fi

if [[ -n "$IDS" ]]; then
  for who in api hub ${deep_scan:+deep-scan}; do
    role="kodus-runtime-$who"
    if [[ "$who" == deep-scan ]]; then
      role="kodus-deep-scan"
      # A store from before Deep Scan's AppRole: its ids are generated with the installer's next run.
      [[ -f "$IDS/$who-role-id" && -f "$IDS/$who-secret-id" ]] || { echo "skipped: $IDS has no $who ids" >&2; continue; }
    fi
    role_id="$(tr -d '\n' <"$IDS/$who-role-id")"
    secret_id="$(tr -d '\n' <"$IDS/$who-secret-id")"
    ok "$(bao_call POST "auth/approle/role/$role/role-id" "{\"role_id\":\"$role_id\"}")" "$role role id"
    # A custom secret id cannot be registered twice: one that already logs in stays.
    if [[ "$(bao_call POST auth/approle/login "{\"role_id\":\"$role_id\",\"secret_id\":\"$secret_id\"}" '')" != 200 ]]; then
      ok "$(bao_call POST "auth/approle/role/$role/custom-secret-id" "{\"secret_id\":\"$secret_id\"}")" "$role secret id"
    fi
  done
fi

# The per-org and per-binding policies of the old model: no token role allows them any more.
removed=0
ok "$(bao_json LIST sys/policies/acl)" "list policies"
legacy="$(python3 -c 'import json,sys
for k in (json.load(open(sys.argv[1])).get("data") or {}).get("keys") or []:
    if k.startswith(("runtime-org-", "runtime-binding-")): print(k)' "$BAO_TMP/body")"
rm -f "$BAO_TMP/body"
for name in $legacy; do
  ok "$(bao_call DELETE "sys/policies/acl/$name")" "delete policy $name"
  removed=$((removed + 1))
done
# The shared injector identity of stores from before the per-claim token: gone (404: it already was).
for target in auth/approle/role/kodus-runtime-injector sys/policies/acl/kodus-runtime-injector; do
  code="$(bao_call DELETE "$target")"
  [[ "$code" == 200 || "$code" == 204 || "$code" == 404 ]] || { echo "failed: delete $target answered $code" >&2; exit 1; }
done
echo "OpenBao roles and policies applied; $removed legacy policies removed; no value was printed."
