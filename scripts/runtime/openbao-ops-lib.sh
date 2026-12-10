# Sourced by the OpenBao operator scripts (openbao-apply-roles.sh, openbao-revoke.sh,
# openbao-rotate-secret-id.sh); not run on its own.
# Gives them: bao_call (an HTTP call that prints only the status), bao_json (an
# HTTP call whose body goes to a 0600 temp file) and bao_admin_login (the
# operator's token, never printed). The admin token is BAO_TOKEN when set, else
# a 15-minute token of the break-glass AppRole kodus-runtime-ops-admin from
# BAO_OPS_ADMIN_DIR/ops-admin-role-id and ops-admin-secret-id, revoked when the
# script exits.
# Needs: ADDR and CA set by the caller; curl and python3. BAO_CLIENT_CERT and
# BAO_CLIENT_KEY: the client certificate an OpenBao with listener/mtls.hcl requires.

BAO_TMP="$(mktemp -d)"
chmod 700 "$BAO_TMP"
BAO_REVOKE_ON_EXIT=""
bao_cleanup() {
  if [[ -n "$BAO_REVOKE_ON_EXIT" ]]; then bao_call POST auth/token/revoke-self '' >/dev/null || true; fi
  rm -rf "$BAO_TMP"
}
trap bao_cleanup EXIT

# method path [json] [token; default BAO_TOKEN, '' for none] -> curl with the
# token and the body in 0600 files, never on the command line (ps shows that).
bao_curl() {
  local out="$1" method="$2" path="$3" body="${4:-}" token="${5-${BAO_TOKEN:-}}"
  local args=(-sS -o "$out" -w '%{http_code}' -X "$method")
  [[ "$ADDR" == https://* ]] && args+=(--cacert "$CA")
  # An OpenBao that requires a client certificate (listener/mtls.hcl).
  [[ -n "${BAO_CLIENT_CERT:-}" ]] && args+=(--cert "$BAO_CLIENT_CERT" --key "${BAO_CLIENT_KEY:?BAO_CLIENT_KEY goes with BAO_CLIENT_CERT}")
  (
    umask 077
    : >"$BAO_TMP/headers"
    [[ -n "$token" ]] && printf 'X-Vault-Token: %s\n' "$token" >>"$BAO_TMP/headers"
    if [[ -n "$body" ]]; then
      printf 'Content-Type: application/json\n' >>"$BAO_TMP/headers"
      printf '%s' "$body" >"$BAO_TMP/request"
      args+=(--data-binary "@$BAO_TMP/request")
    fi
    curl "${args[@]}" -H "@$BAO_TMP/headers" "$ADDR/v1/$path"
    rm -f "$BAO_TMP/headers" "$BAO_TMP/request"
  )
}

# method path [json] [token]: prints the HTTP status only.
bao_call() { bao_curl /dev/null "$@"; }

# method path [json] [token]: the body goes to $BAO_TMP/body (0600), the status is printed.
bao_json() { bao_curl "$BAO_TMP/body" "$@"; }

# A JSON field of the last bao_json body (dotted path), or empty.
bao_field() {
  python3 -c 'import json,sys
v=json.load(open(sys.argv[1]))
for k in sys.argv[2].split("."):
    v = v.get(k) if isinstance(v, dict) else None
print("" if v is None else (" ".join(v) if isinstance(v, list) else v))' "$BAO_TMP/body" "$1"
}

# The JSON string of stdin.
json_string() { python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))'; }

# Sets BAO_TOKEN (exported for this script only): BAO_TOKEN as given, or an ops-admin login.
bao_admin_login() {
  [[ -n "${BAO_TOKEN:-}" ]] && return 0
  local dir="${BAO_OPS_ADMIN_DIR:?BAO_TOKEN or BAO_OPS_ADMIN_DIR (with ops-admin-role-id and ops-admin-secret-id) is required}"
  local body
  body="$(python3 -c 'import json,sys; print(json.dumps({"role_id": open(sys.argv[1]).read().strip(), "secret_id": open(sys.argv[2]).read().strip()}))' "$dir/ops-admin-role-id" "$dir/ops-admin-secret-id")"
  local code
  code="$(bao_json POST auth/approle/login "$body" '')"
  [[ "$code" == 200 ]] || { echo "ops-admin login answered $code" >&2; exit 1; }
  BAO_TOKEN="$(bao_field auth.client_token)"
  rm -f "$BAO_TMP/body"
  [[ -n "$BAO_TOKEN" ]] || { echo "ops-admin login returned no token" >&2; exit 1; }
  BAO_REVOKE_ON_EXIT=1
}
