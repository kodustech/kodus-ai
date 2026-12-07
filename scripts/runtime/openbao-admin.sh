#!/usr/bin/env bash
# Break-glass operations on the Runtime's OpenBao, with the admin AppRole the
# self-initialization creates (docker/openbao/policies/kodus-runtime-admin.hcl,
# docs/runtime/sandbox.md "Operating OpenBao"). It reads no secret and prints
# no token or secret id: new secret ids go to files (mode 600).
#
# Environment:
#   BAO_ADDR                 https://host:8200
#   BAO_CACERT               the CA OpenBao's certificate chains to
#   BAO_ADMIN_ROLE_ID_FILE   the admin AppRole's role id file
#   BAO_ADMIN_SECRET_ID_FILE its secret id file (kept offline; bring it for the run)
#
# Commands:
#   apply [policies-dir]
#       Re-applies what docker/openbao/config/initialize.hcl sets on a new store
#       (it never runs again on an existing one): the runtime policies, the
#       runtime-claim token role, the AppRoles' settings; removes the per-org and
#       per-binding policies the hub wrote before the claim policies were static,
#       and the shared injector AppRole and policy. Run it after each upgrade.
#   rotate-secret-id <role> <out-file>
#       A new secret id for kodus-runtime-{api,hub,admin}, written to <out-file>
#       (its accessor to <out-file>.accessor). The old ones keep working until
#       revoke-other-secret-ids: deploy the new file first.
#   revoke-other-secret-ids <role> <keep-accessor-file>
#       Destroys every secret id of <role> but the one whose accessor is in the file.
#   revoke-secret-id-accessor <role> <accessor>
#       Destroys one secret id (a leaked one) by its accessor.
#   revoke-token-accessor <accessor>
#       Ends a token (a claim token, a hub or API session) by its accessor.
set -euo pipefail
ROLES="kodus-runtime-api kodus-runtime-hub kodus-runtime-admin"
: "${BAO_ADDR:?BAO_ADDR (https://host:8200) is required}"
: "${BAO_CACERT:?BAO_CACERT is required}"
: "${BAO_ADMIN_ROLE_ID_FILE:?BAO_ADMIN_ROLE_ID_FILE is required}"
: "${BAO_ADMIN_SECRET_ID_FILE:?BAO_ADMIN_SECRET_ID_FILE is required}"
command -v python3 >/dev/null || { echo "python3 is required" >&2; exit 1; }
WORK="$(mktemp -d)"
chmod 700 "$WORK"
trap 'rm -rf "$WORK"' EXIT
umask 077

# call METHOD PATH [JSON-FILE]: the status on stdout, the body in $WORK/body.
call() {
  local args=(-sS --cacert "$BAO_CACERT" -o "$WORK/body" -w '%{http_code}' -X "$1" -H "X-Vault-Request: true")
  [[ -f "$WORK/token" ]] && args+=(-H "@$WORK/token")
  [[ -n "${3:-}" ]] && args+=(-H 'Content-Type: application/json' --data-binary "@$3")
  curl "${args[@]}" "$BAO_ADDR/v1/$2"
}
ok() { [[ "$1" == 200 || "$1" == 204 ]] || { echo "failed: $2 answered $1" >&2; exit 1; }; }
# json KEY=VALUE...: a JSON object in a file; VALUE @file reads a file, json: a literal JSON value.
json() {
  local out="$WORK/req.json"
  python3 - "$out" "$@" <<'PY'
import json, sys
out, pairs = sys.argv[1], sys.argv[2:]
body = {}
for p in pairs:
    k, v = p.split('=', 1)
    if v.startswith('@'):
        body[k] = open(v[1:]).read().strip() if k != 'policy' else open(v[1:]).read()
    elif v.startswith('json:'):
        body[k] = json.loads(v[5:])
    else:
        body[k] = v
with open(out, 'w') as f:
    json.dump(body, f)
PY
  echo "$out"
}
field() { python3 -c 'import json,sys
d=json.load(open(sys.argv[1]))
for k in sys.argv[2:]: d=d[k]
print(d if isinstance(d,str) else json.dumps(d))' "$WORK/body" "$@"; }
role_ok() { [[ " $ROLES " == *" $1 "* ]] || { echo "role must be one of: $ROLES" >&2; exit 1; }; }

login() {
  ok "$(call POST auth/approle/login "$(json role_id=@"$BAO_ADMIN_ROLE_ID_FILE" secret_id=@"$BAO_ADMIN_SECRET_ID_FILE")")" "admin login"
  # The token goes into a header file, never onto a command line.
  printf 'X-Vault-Token: %s\n' "$(field auth client_token)" >"$WORK/token"
  rm -f "$WORK/body"
}

apply() {
  local dir="${1:-$(cd "$(dirname "$0")/../.." && pwd)/docker/openbao/policies}"
  local name
  for name in kodus-runtime-api kodus-runtime-hub kodus-runtime-claim-org kodus-runtime-claim-environment kodus-runtime-admin; do
    ok "$(call PUT "sys/policies/acl/$name" "$(json policy=@"$dir/$name.hcl")")" "policy $name"
  done
  # Same values as initialize.hcl; allowed_policies_glob emptied (it allowed any runtime-org-* policy).
  ok "$(call POST auth/token/roles/runtime-claim "$(json orphan=json:true renewable=json:false \
    'allowed_policies=json:["kodus-runtime-claim-org","kodus-runtime-claim-environment"]' 'allowed_policies_glob=json:[]' \
    'allowed_entity_aliases=json:["runtime-claim-*"]' token_no_default_policy=json:true token_type=service \
    token_num_uses=json:0 token_explicit_max_ttl=6h)")" "token role runtime-claim"
  ok "$(call POST auth/approle/role/kodus-runtime-api "$(json 'token_policies=json:["kodus-runtime-api"]' token_no_default_policy=json:true token_ttl=1h token_max_ttl=4h secret_id_ttl=0)")" "role api"
  ok "$(call POST auth/approle/role/kodus-runtime-hub "$(json 'token_policies=json:["kodus-runtime-hub"]' token_no_default_policy=json:true token_ttl=1h token_max_ttl=4h secret_id_ttl=0)")" "role hub"
  ok "$(call POST auth/approle/role/kodus-runtime-admin "$(json 'token_policies=json:["kodus-runtime-admin"]' token_no_default_policy=json:true token_ttl=15m token_max_ttl=1h secret_id_ttl=0)")" "role admin"
  # Legacy per-org (runtime-org-*) and per-binding (runtime-binding-*) policies: no token role allows them any more.
  local code removed=0
  code="$(call LIST sys/policies/acl)"
  ok "$code" "list policies"
  for name in $(python3 -c 'import json,sys
for k in json.load(open(sys.argv[1]))["data"]["keys"]:
    if k.startswith(("runtime-org-","runtime-binding-")): print(k)' "$WORK/body"); do
    ok "$(call DELETE "sys/policies/acl/$name")" "delete policy $name"
    removed=$((removed + 1))
  done
  # The shared injector identity that read every org's secrets (404: already gone, or never there).
  for target in auth/approle/role/kodus-runtime-injector sys/policies/acl/kodus-runtime-injector; do
    code="$(call DELETE "$target")"
    [[ "$code" == 200 || "$code" == 204 || "$code" == 404 ]] || { echo "failed: delete $target answered $code" >&2; exit 1; }
  done
  echo "applied: policies, token role, AppRole settings; $removed legacy policies removed"
}

rotate_secret_id() {
  local role="$1" out="$2"
  role_ok "$role"
  [[ -e "$out" ]] && { echo "$out exists: choose a new file" >&2; exit 1; }
  ok "$(call POST "auth/approle/role/$role/secret-id" "$(json)")" "secret id for $role"
  (umask 077; field data secret_id | tr -d '\n' >"$out"; field data secret_id_accessor >"$out.accessor")
  rm -f "$WORK/body"
  echo "new secret id for $role written to $out (accessor in $out.accessor); old ones still work until revoke-other-secret-ids"
}

revoke_other_secret_ids() {
  local role="$1" keep
  role_ok "$role"
  keep="$(tr -d '\n' <"$2")"
  [[ -n "$keep" ]] || { echo "no accessor in $2" >&2; exit 1; }
  local code n=0 accessor
  code="$(call LIST "auth/approle/role/$role/secret-id")"
  [[ "$code" == 404 ]] && { echo "no secret id to revoke"; return; }
  ok "$code" "list secret ids of $role"
  grep -qF "\"$keep\"" "$WORK/body" || { echo "the accessor to keep is not a secret id of $role: nothing revoked" >&2; exit 1; }
  for accessor in $(field data keys | python3 -c 'import json,sys; print("\n".join(json.load(sys.stdin)))'); do
    [[ "$accessor" == "$keep" ]] && continue
    ok "$(call POST "auth/approle/role/$role/secret-id-accessor/destroy" "$(json secret_id_accessor="$accessor")")" "destroy a secret id of $role"
    n=$((n + 1))
  done
  echo "$n secret id(s) of $role destroyed"
}

revoke_secret_id_accessor() {
  role_ok "$1"
  ok "$(call POST "auth/approle/role/$1/secret-id-accessor/destroy" "$(json secret_id_accessor="$2")")" "destroy the secret id"
  echo "secret id destroyed"
}

revoke_token_accessor() {
  local code
  code="$(call POST auth/token/revoke-accessor "$(json accessor="$1")")"
  # 400: the token is already gone, which is what a revoke wants.
  [[ "$code" == 200 || "$code" == 204 || "$code" == 400 ]] || { echo "failed: revoke answered $code" >&2; exit 1; }
  echo "token revoked"
}

cmd="${1:-}"
shift || true
case "$cmd" in
  apply) login; apply "$@" ;;
  rotate-secret-id) [[ $# == 2 ]] || { echo "usage: $0 rotate-secret-id <role> <out-file>" >&2; exit 2; }; login; rotate_secret_id "$@" ;;
  revoke-other-secret-ids) [[ $# == 2 ]] || { echo "usage: $0 revoke-other-secret-ids <role> <keep-accessor-file>" >&2; exit 2; }; login; revoke_other_secret_ids "$@" ;;
  revoke-secret-id-accessor) [[ $# == 2 ]] || { echo "usage: $0 revoke-secret-id-accessor <role> <accessor>" >&2; exit 2; }; login; revoke_secret_id_accessor "$@" ;;
  revoke-token-accessor) [[ $# == 1 ]] || { echo "usage: $0 revoke-token-accessor <accessor>" >&2; exit 2; }; login; revoke_token_accessor "$@" ;;
  *) sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
