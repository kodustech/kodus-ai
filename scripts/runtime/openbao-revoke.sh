#!/usr/bin/env bash
# What: ends one leaked credential of the Runtime's OpenBao by its accessor:
#   token <accessor>                    a token (a claim token, a hub or API
#                                       session); the audit log names accessors
#   secret-id <api|hub|ops-admin> <accessor>
#                                       one secret id of that AppRole (to replace
#                                       every secret id of a role without a gap,
#                                       use openbao-rotate-secret-id.sh)
# When: a token or a secret id may have leaked.
# Who: the store's operator, as the break-glass AppRole kodus-runtime-ops-admin
#   (BAO_OPS_ADMIN_DIR) or with an admin token in BAO_TOKEN. No token, id or
#   value is printed; an accessor cannot be used as a token or a secret id.
# Idempotent: yes. A token already gone answers 400, which is what a revoke
#   wants.
# Usage: BAO_OPS_ADMIN_DIR=<dir> scripts/runtime/openbao-revoke.sh <https://addr:8200> <ca.pem> token <accessor>
#        BAO_OPS_ADMIN_DIR=<dir> scripts/runtime/openbao-revoke.sh <https://addr:8200> <ca.pem> secret-id <api|hub|ops-admin> <accessor>
set -euo pipefail
ADDR="${1:?OpenBao address (https://host:8200)}"
CA="${2:?CA file}"
WHAT="${3:?token or secret-id}"
accessor_json() { python3 -c 'import json,sys; print(json.dumps({sys.argv[1]: sys.argv[2]}))' "$1" "$2"; }

case "$WHAT" in
token)
  ACCESSOR="${4:?the accessor of the token}"
  # shellcheck source=scripts/runtime/openbao-ops-lib.sh
  source "$(dirname "$0")/openbao-ops-lib.sh"
  bao_admin_login
  code="$(bao_call POST auth/token/revoke-accessor "$(accessor_json accessor "$ACCESSOR")")"
  # 400: the token is already gone.
  [[ "$code" == 200 || "$code" == 204 || "$code" == 400 ]] || { echo "revoke answered $code" >&2; exit 1; }
  echo "token revoked."
  ;;
secret-id)
  WHO="${4:?api, hub or ops-admin}"
  ACCESSOR="${5:?the accessor of the secret id}"
  [[ "$WHO" == api || "$WHO" == hub || "$WHO" == ops-admin ]] || { echo "unknown AppRole: $WHO" >&2; exit 1; }
  # shellcheck source=scripts/runtime/openbao-ops-lib.sh
  source "$(dirname "$0")/openbao-ops-lib.sh"
  bao_admin_login
  code="$(bao_call POST "auth/approle/role/kodus-runtime-$WHO/secret-id-accessor/destroy" "$(accessor_json secret_id_accessor "$ACCESSOR")")"
  [[ "$code" == 200 || "$code" == 204 ]] || { echo "destroy answered $code" >&2; exit 1; }
  echo "secret id of kodus-runtime-$WHO destroyed."
  ;;
*) echo "unknown: $WHAT (token or secret-id)" >&2; exit 1 ;;
esac
