#!/usr/bin/env bash
# What: the material the dev Runtime's OpenBao (docker-compose.dev.yml, profile
#   runtime-secrets) reads, written into a gitignored directory; no value is
#   printed:
#   tls.pem / tls.key          OpenBao's server certificate (runtime-openbao,
#                              localhost, 127.0.0.1), 30 days, signed by the dev
#                              CA of scripts/runtime/dev-ca.sh when it exists
#   ca.pem                     the CA the API, the hub, the injector and the
#                              compose healthcheck trust for it
#   unseal.key                 the 32-byte static auto-unseal key
#   clients-ca.pem/.key        the CA of the API's and the hub's OpenBao client
#                              certificates (never the hub's cell CA)
#   api-client.pem/.key,       their client certificates, 30 days
#   hub-client.pem/.key
#   client-ca.pem              what listener/mtls.hcl accepts: clients-ca.pem and
#                              the dev hub CA (../ca.pem, the cells' identities)
#                              when scripts/runtime/dev-ca.sh made it
#   api-role-id/-secret-id     the API's AppRole (writes, never reads)
#   hub-role-id/-secret-id     the hub's AppRole (mints the per-claim token the
#                              injector reads one org's secrets with; reads none)
#   ops-admin-role-id/-secret-id  the operator's break-glass AppRole
#                              (scripts/runtime/openbao-apply-roles.sh,
#                              openbao-rotate-secret-id.sh); never in api.env/hub.env
#   pg-password / pgpass       the openbao Postgres role's password, and the
#                              PGPASSFILE OpenBao reads it from
#   api.env / hub.env          the RUNTIME_OPENBAO_* of the API and of the hub
#                              (paths as their containers see them)
# When: once per dev machine, before the runtime-secrets profile's first start;
#   again to renew the certificate (the rest is kept). scripts/runtime/dev-up.sh
#   runs it when api.env is missing.
# Who: a developer. DEV ONLY: production material comes from the installer (or
#   Cloud's deployment) with the same file names: docs/runtime/self-hosted.md
#   "OpenBao: operate it".
# Idempotent: yes. The key, the AppRole ids and the password are generated
#   once and kept (the store was sealed and initialized with them); only the
#   certificate is renewed. The files stay 0600 on the host; the container
#   reads them as the host user (RUNTIME_OPENBAO_UID, the compose service's user).
# Usage: scripts/runtime/dev-openbao.sh [out-dir]
set -euo pipefail
OUT="${1:-${RUNTIME_CERTS_DIR:-.runtime-certs}}/openbao"
command -v openssl >/dev/null || { echo "openssl is required" >&2; exit 1; }
mkdir -p "$OUT"
chmod 700 "$OUT"
umask 077
cd "$OUT"

if [[ -f ../ca.pem && -f ../ca.key ]]; then
  cp ../ca.pem ca.pem
  CA_CERT=../ca.pem CA_KEY=../ca.key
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
rm -f tls.csr tls.ext ./*.srl ../*.srl

# The OpenBao client CA (kept) and the API's and the hub's client certificates
# (renewed), for RUNTIME_OPENBAO_LISTENER=mtls.
if [[ ! -f clients-ca.pem ]]; then
  openssl ecparam -name prime256v1 -genkey -noout 2>/dev/null | openssl pkcs8 -topk8 -nocrypt -out clients-ca.key
  openssl req -x509 -new -key clients-ca.key -sha256 -days 365 -subj "/O=kodus-runtime/CN=openbao clients dev CA" \
    -addext "basicConstraints=critical,CA:TRUE,pathlen:0" -addext "keyUsage=critical,keyCertSign,cRLSign" -out clients-ca.pem
fi
for who in api hub; do
  openssl ecparam -name prime256v1 -genkey -noout 2>/dev/null | openssl pkcs8 -topk8 -nocrypt -out "$who-client.key"
  openssl req -new -key "$who-client.key" -subj "/O=kodus-runtime/OU=openbao-client/CN=kodus-runtime-$who" -out "$who-client.csr"
  printf '%s\n' "basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=clientAuth" >"$who-client.ext"
  openssl x509 -req -in "$who-client.csr" -CA clients-ca.pem -CAkey clients-ca.key -CAcreateserial -sha256 -days 30 \
    -extfile "$who-client.ext" -out "$who-client.pem" 2>/dev/null
  rm -f "$who-client.csr" "$who-client.ext"
done
rm -f ./*.srl
cp clients-ca.pem client-ca.pem
[[ -f ../ca.pem ]] && cat ../ca.pem >>client-ca.pem

# Generated once: storage encrypted under the key, and AppRole ids set at the
# first start, must survive a rerun of this script.
[[ -f unseal.key ]] || openssl rand -out unseal.key 32
for f in api-role-id api-secret-id hub-role-id hub-secret-id ops-admin-role-id ops-admin-secret-id pg-password; do
  # No trailing newline: OpenBao's self-init reads the file as is.
  [[ -f $f ]] || openssl rand -hex 24 | tr -d '\n' >"$f"
done
# OpenBao's Postgres client (pgx) reads the password from PGPASSFILE.
printf 'db_postgres:5432:kodus_openbao:openbao:%s\n' "$(cat pg-password)" >pgpass
chmod 600 ./*

cat >api.env <<ENV
RUNTIME_OPENBAO_ADDR=https://runtime-openbao:8200
RUNTIME_OPENBAO_MOUNT=runtime-kv
RUNTIME_OPENBAO_CA_FILE=/certs/openbao/ca.pem
RUNTIME_OPENBAO_ROLE_ID_FILE=/certs/openbao/api-role-id
RUNTIME_OPENBAO_SECRET_ID_FILE=/certs/openbao/api-secret-id
RUNTIME_OPENBAO_CLIENT_CERT_FILE=/certs/openbao/api-client.pem
RUNTIME_OPENBAO_CLIENT_KEY_FILE=/certs/openbao/api-client.key
ENV
# The hub's side (RUNTIME_OPENBAO_* for apps/runtime, paths as its container sees them).
cat >hub.env <<ENV
RUNTIME_OPENBAO_ADDR=https://runtime-openbao:8200
RUNTIME_OPENBAO_MOUNT=runtime-kv
RUNTIME_OPENBAO_CA_FILE=/certs/openbao/ca.pem
RUNTIME_OPENBAO_ROLE_ID_FILE=/certs/openbao/hub-role-id
RUNTIME_OPENBAO_SECRET_ID_FILE=/certs/openbao/hub-secret-id
RUNTIME_OPENBAO_CLIENT_CERT_FILE=/certs/openbao/hub-client.pem
RUNTIME_OPENBAO_CLIENT_KEY_FILE=/certs/openbao/hub-client.key
ENV
echo "OpenBao dev material written to $(pwd); values were not printed"
