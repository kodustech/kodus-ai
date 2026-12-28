#!/usr/bin/env bash
# What: rotates the secret id of one of the Runtime's AppRoles (api, hub, or
#   ops-admin) in two steps, so the client never loses its login:
#   start   generates a new secret id into <ids-dir>/<who>-secret-id.new (0600),
#           registers it, checks that it logs in, and keeps its accessor in
#           <who>-secret-id.accessor. The old one still works.
#   finish  after the client reads the new file (move it over <who>-secret-id,
#           or copy it to the client, and restart the client to switch at once):
#           destroys every other secret id of the role.
# When: on a schedule, when a person who held a secret id leaves, or when one
#   may have leaked.
# Who: the store's operator, as the break-glass AppRole kodus-runtime-ops-admin
#   (BAO_OPS_ADMIN_DIR) or with an admin token in BAO_TOKEN. No token, id or
#   value is printed, and none is put on a command line.
# Idempotent: start makes a new secret id each run (finish removes the extra
#   ones); finish is idempotent.
# Usage: BAO_OPS_ADMIN_DIR=<dir> scripts/runtime/openbao-rotate-secret-id.sh <https://addr:8200> <ca.pem> <api|hub|ops-admin> <ids-dir> <start|finish>
set -euo pipefail
ADDR="${1:?OpenBao address (https://host:8200)}"
CA="${2:?CA file}"
WHO="${3:?api, hub or ops-admin}"
IDS="${4:?directory with the AppRole id files}"
STEP="${5:?start or finish}"
[[ "$WHO" == api || "$WHO" == hub || "$WHO" == ops-admin ]] || { echo "unknown AppRole: $WHO" >&2; exit 1; }
ROLE="kodus-runtime-$WHO"
# shellcheck source=scripts/runtime/openbao-ops-lib.sh
source "$(dirname "$0")/openbao-ops-lib.sh"
bao_admin_login

case "$STEP" in
start)
  (umask 077; openssl rand -hex 24 | tr -d '\n' >"$IDS/$WHO-secret-id.new")
  secret_id="$(cat "$IDS/$WHO-secret-id.new")"
  code="$(bao_json POST "auth/approle/role/$ROLE/custom-secret-id" "{\"secret_id\":\"$secret_id\"}")"
  [[ "$code" == 200 ]] || { rm -f "$IDS/$WHO-secret-id.new"; echo "register answered $code" >&2; exit 1; }
  bao_field data.secret_id_accessor >"$IDS/$WHO-secret-id.accessor"
  rm -f "$BAO_TMP/body"
  role_id="$(tr -d '\n' <"$IDS/$WHO-role-id")"
  code="$(bao_call POST auth/approle/login "{\"role_id\":\"$role_id\",\"secret_id\":\"$secret_id\"}" '')"
  [[ "$code" == 200 ]] || { echo "the new secret id does not log in ($code); nothing else changed" >&2; exit 1; }
  echo "new secret id of $ROLE in $IDS/$WHO-secret-id.new (not printed). Hand it to the client, then run finish."
  ;;
finish)
  keep="$(cat "$IDS/$WHO-secret-id.accessor")"
  [[ -n "$keep" ]] || { echo "no accessor kept by start" >&2; exit 1; }
  code="$(bao_json LIST "auth/approle/role/$ROLE/secret-id")"
  [[ "$code" == 200 ]] || { echo "list answered $code" >&2; exit 1; }
  accessors="$(bao_field data.keys)"
  [[ " $accessors " == *" $keep "* ]] || { echo "the new secret id is not registered; nothing destroyed" >&2; exit 1; }
  for a in $accessors; do
    [[ "$a" == "$keep" ]] && continue
    code="$(bao_call POST "auth/approle/role/$ROLE/secret-id-accessor/destroy" "{\"secret_id_accessor\":\"$a\"}")"
    [[ "$code" == 204 || "$code" == 200 ]] || { echo "destroy answered $code" >&2; exit 1; }
  done
  echo "every other secret id of $ROLE destroyed."
  ;;
*) echo "unknown step: $STEP" >&2; exit 1 ;;
esac
