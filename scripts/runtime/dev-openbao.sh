#!/usr/bin/env bash
# Dev material for the Runtime's OpenBao (docker-compose.dev.yml, profile
# runtime-secrets). Writes into two gitignored directories, never prints a value.
# The server's directory (RUNTIME_OPENBAO_DIR, default .runtime-openbao next to
# the certs directory; only runtime-openbao and runtime-openbao-db mount it):
#   tls.pem / tls.key          OpenBao's server certificate (runtime-openbao,
#                              localhost, 127.0.0.1), signed by the dev CA of
#                              scripts/runtime/dev-ca.sh when it exists
#   ca.pem                     the CA the API and the injector trust for it
#   unseal.key                 the 32-byte static auto-unseal key
#   api-role-id/-secret-id     the API's AppRole (writes, never reads)
#   hub-role-id/-secret-id     the hub's AppRole (mints the per-claim token the
#                              injector reads one org's secrets with; reads none)
#   admin-role-id/-secret-id   the break-glass AppRole (scripts/runtime/
#                              openbao-admin.sh). Root-equivalent while held: it
#                              never goes where the API, hub or worker can read
#                              it; outside dev, keep the secret id offline after
#                              the first start
#   pg-password / pgpass       the openbao Postgres role's password, and the
#                              PGPASSFILE OpenBao reads it from
# The clients' directory (<certs>/openbao, inside the /certs the API, hub and
# worker mount): copies of ca.pem, api-*, hub-*, and
#   api.env / hub.env          what the API and the hub need (paths as their
#                              containers see them)
# The files stay 0600 on the host; the container reads them as the host user
# (RUNTIME_OPENBAO_UID, the compose service's user).
# Usage: scripts/runtime/dev-openbao.sh [certs-dir]
set -euo pipefail
CERTS="${1:-${RUNTIME_CERTS_DIR:-.runtime-certs}}"
CLIENT="$CERTS/openbao"
SERVER="${RUNTIME_OPENBAO_DIR:-$(dirname "$CERTS")/.runtime-openbao}"
command -v openssl >/dev/null || { echo "openssl is required" >&2; exit 1; }
mkdir -p "$CLIENT" "$SERVER"
chmod 700 "$CLIENT" "$SERVER"
CERTS="$(cd "$CERTS" && pwd)" CLIENT="$(cd "$CLIENT" && pwd)" SERVER="$(cd "$SERVER" && pwd)"
umask 077

# Material an earlier version of this script wrote into the clients' directory
# moves to the server's (the unseal key and the AppRole ids must survive: the
# storage is encrypted under the key and the roles were set from the ids).
for f in unseal.key api-role-id api-secret-id hub-role-id hub-secret-id admin-role-id admin-secret-id pg-password pgpass tls.pem tls.key own-ca.pem own-ca.key; do
  if [[ -f "$CLIENT/$f" && ! -f "$SERVER/$f" ]]; then mv "$CLIENT/$f" "$SERVER/$f"; fi
done
# Never left where the services mount, whatever wrote it there.
rm -f "$CLIENT"/admin-role-id "$CLIENT"/admin-secret-id "$CLIENT"/unseal.key "$CLIENT"/pg-password "$CLIENT"/pgpass "$CLIENT"/tls.key "$CLIENT"/own-ca.key
cd "$SERVER"

if [[ -f "$CERTS/ca.pem" && -f "$CERTS/ca.key" ]]; then
  cp "$CERTS/ca.pem" ca.pem
  CA_CERT="$CERTS/ca.pem" CA_KEY="$CERTS/ca.key"
else
  if [[ ! -f own-ca.pem ]]; then
    openssl ecparam -name prime256v1 -genkey -noout 2>/dev/null | openssl pkcs8 -topk8 -nocrypt -out own-ca.key
    openssl req -x509 -new -key own-ca.key -sha256 -days 365 -subj "/O=kodus-runtime/CN=openbao dev CA" \
      -addext "basicConstraints=critical,CA:TRUE,pathlen:0" -addext "keyUsage=critical,keyCertSign,cRLSign" -out own-ca.pem
  fi
  cp own-ca.pem ca.pem
  CA_CERT=own-ca.pem CA_KEY=own-ca.key
fi

openssl ecparam -name prime256v1 -genkey -noout 2>/dev/null | openssl pkcs8 -topk8 -nocrypt -out tls.key
openssl req -new -key tls.key -subj "/O=kodus-runtime/OU=openbao/CN=runtime-openbao" -out tls.csr
printf '%s\n' "basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=serverAuth
subjectAltName=DNS:runtime-openbao,DNS:localhost,IP:127.0.0.1" >tls.ext
openssl x509 -req -in tls.csr -CA "$CA_CERT" -CAkey "$CA_KEY" -CAcreateserial -sha256 -days 30 -extfile tls.ext -out tls.pem 2>/dev/null
rm -f tls.csr tls.ext ./*.srl "$CERTS"/*.srl

# Generated once: storage encrypted under the key, and AppRole ids set at the
# first start, must survive a rerun of this script.
[[ -f unseal.key ]] || openssl rand -out unseal.key 32
for f in api-role-id api-secret-id hub-role-id hub-secret-id admin-role-id admin-secret-id pg-password; do
  # No trailing newline: OpenBao's self-init reads the file as is.
  [[ -f $f ]] || openssl rand -hex 24 | tr -d '\n' >"$f"
done
# OpenBao's Postgres client (pgx) reads the password from PGPASSFILE.
printf 'db_postgres:5432:kodus_openbao:openbao:%s\n' "$(cat pg-password)" >pgpass
chmod 600 ./*

# What the API and the hub read, and nothing else.
for f in ca.pem api-role-id api-secret-id hub-role-id hub-secret-id; do cp "$f" "$CLIENT/$f"; done
cd "$CLIENT"
cat >api.env <<ENV
RUNTIME_OPENBAO_ADDR=https://runtime-openbao:8200
RUNTIME_OPENBAO_MOUNT=runtime-kv
RUNTIME_OPENBAO_CA_FILE=/certs/openbao/ca.pem
RUNTIME_OPENBAO_ROLE_ID_FILE=/certs/openbao/api-role-id
RUNTIME_OPENBAO_SECRET_ID_FILE=/certs/openbao/api-secret-id
ENV
# The hub's side (RUNTIME_OPENBAO_* for apps/runtime, paths as its container sees them).
cat >hub.env <<ENV
RUNTIME_OPENBAO_ADDR=https://runtime-openbao:8200
RUNTIME_OPENBAO_MOUNT=runtime-kv
RUNTIME_OPENBAO_CA_FILE=/certs/openbao/ca.pem
RUNTIME_OPENBAO_ROLE_ID_FILE=/certs/openbao/hub-role-id
RUNTIME_OPENBAO_SECRET_ID_FILE=/certs/openbao/hub-secret-id
ENV
chmod 600 ./*
echo "OpenBao dev material written to $SERVER (server) and $CLIENT (API and hub); values were not printed"
