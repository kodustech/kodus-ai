#!/usr/bin/env bash
# What: the material the dev Runtime's OpenBao (docker-compose.dev.yml, profile
#   runtime-secrets) and its clients read, written into two gitignored
#   directories; no value is printed.
# The server's directory (RUNTIME_OPENBAO_DIR, default .runtime-openbao next to
# the certs directory; only runtime-openbao and runtime-openbao-db mount it, and
# the services that mount the checkout as their code see an empty directory there):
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
#                              the dev hub CA (<certs>/ca.pem, the cells' identities)
#                              when scripts/runtime/dev-ca.sh made it
#   api-role-id/-secret-id     the API's AppRole (writes, never reads)
#   hub-role-id/-secret-id     the hub's AppRole (mints the per-claim token the
#                              injector reads one org's secrets with; reads none)
#   ops-admin-role-id/-secret-id  the operator's break-glass AppRole
#                              (scripts/runtime/openbao-apply-roles.sh,
#                              openbao-rotate-secret-id.sh, openbao-revoke.sh).
#                              An administrator of the secrets while held: it
#                              never goes where the API, hub or worker can read
#                              it; outside dev, keep the secret id offline after
#                              the first start
#   deep-scan-role-id/-secret-id  Deep Scan's AppRole (signs cloud connection
#                              assertions with transit keys; reads no secret)
#   deep-scan-client.pem/.key  its client certificate, 30 days
#   pg-password / pgpass       the openbao Postgres role's password, and the
#                              PGPASSFILE OpenBao reads it from
# The clients' directory (<certs>/openbao, inside the /certs the API, the hub,
# the runtime-worker, the fleet and the preview edge all mount): copies of
# ca.pem and api-* (the API's AppRole ids and client certificate; it writes and
# can never read a value back), and
#   api.env / hub.env          the API's API_RUNTIME_OPENBAO_* and the hub's RUNTIME_OPENBAO_*
#                              (paths as their containers see them)
# The hub's directory (<server>/hub, mounted only into runtime-hub, at
# /openbao-hub): copies of hub-* (its AppRole ids and client certificate). The
# hub's AppRole mints a read token for any organization, so it is never in the
# directory every service mounts.
# Deep Scan's directory (<certs>/openbao-deep-scan, the only part the worker
# mounts): ca.pem, deep-scan-* (AppRole ids and client certificate) and
#   deep-scan.env              API_DEEP_SCAN_OPENBAO_* for the API and the worker
# When: once per dev machine, before the runtime-secrets profile's first start;
#   again to renew the certificates (the rest is kept). scripts/runtime/dev-up.sh
#   runs it when api.env is missing.
# Who: a developer. DEV ONLY: production material comes from the installer (or
#   Cloud's deployment) with the same file names: docs/runtime/self-hosted.md
#   "OpenBao: operate it".
# Idempotent: yes. The key, the AppRole ids and the password are generated
#   once and kept (the store was sealed and initialized with them); only the
#   certificates are renewed. The files stay 0600 on the host; the container
#   reads them as the host user (RUNTIME_OPENBAO_UID, the compose service's user).
# Usage: scripts/runtime/dev-openbao.sh [certs-dir]
set -euo pipefail
CERTS="${1:-${RUNTIME_CERTS_DIR:-.runtime-certs}}"
CLIENT="$CERTS/openbao"
DEEP_SCAN="$CERTS/openbao-deep-scan"
SERVER="${RUNTIME_OPENBAO_DIR:-$(dirname "$CERTS")/.runtime-openbao}"
HUB="$SERVER/hub"
command -v openssl >/dev/null || { echo "openssl is required" >&2; exit 1; }
# The compose files cover this directory inside each service's code mount, so a service started before this script ran
# leaves it here as an empty mount point, owned by root on Linux.
if [[ -e "$SERVER" && ! -w "$SERVER" ]]; then
  echo "$SERVER is not writable by $(id -un) (a container may have created it as an empty mount point): give it to that user and run this again" >&2
  exit 1
fi
mkdir -p "$CLIENT" "$SERVER" "$HUB" "$DEEP_SCAN"
chmod 700 "$CLIENT" "$SERVER" "$HUB" "$DEEP_SCAN"
CERTS="$(cd "$CERTS" && pwd)" CLIENT="$(cd "$CLIENT" && pwd)" SERVER="$(cd "$SERVER" && pwd)" HUB="$(cd "$HUB" && pwd)" DEEP_SCAN="$(cd "$DEEP_SCAN" && pwd)"
umask 077

# Material an earlier version of this script wrote into the clients' directory
# moves to the server's (the unseal key and the AppRole ids must survive: the
# storage is encrypted under the key and the roles were set from the ids).
for f in unseal.key api-role-id api-secret-id hub-role-id hub-secret-id deep-scan-role-id deep-scan-secret-id ops-admin-role-id ops-admin-secret-id pg-password pgpass tls.pem tls.key own-ca.pem own-ca.key clients-ca.pem clients-ca.key client-ca.pem; do
  if [[ -f "$CLIENT/$f" && ! -f "$SERVER/$f" ]]; then mv "$CLIENT/$f" "$SERVER/$f"; fi
done
# Never left where the services mount, whatever wrote it there.
rm -f "$CLIENT"/ops-admin-role-id "$CLIENT"/ops-admin-secret-id "$CLIENT"/admin-role-id "$CLIENT"/admin-secret-id "$CLIENT"/unseal.key "$CLIENT"/pg-password "$CLIENT"/pgpass "$CLIENT"/tls.key "$CLIENT"/own-ca.key "$CLIENT"/clients-ca.key
# The hub's AppRole and client key: only in the directory runtime-hub mounts (an earlier layout copied them here).
rm -f "$CLIENT"/hub-role-id "$CLIENT"/hub-secret-id "$CLIENT"/hub-client.pem "$CLIENT"/hub-client.key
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

# The OpenBao client CA (kept) and the API's and the hub's client certificates
# (renewed), for RUNTIME_OPENBAO_LISTENER=mtls.
if [[ ! -f clients-ca.pem ]]; then
  openssl ecparam -name prime256v1 -genkey -noout 2>/dev/null | openssl pkcs8 -topk8 -nocrypt -out clients-ca.key
  openssl req -x509 -new -key clients-ca.key -sha256 -days 365 -subj "/O=kodus-runtime/CN=openbao clients dev CA" \
    -addext "basicConstraints=critical,CA:TRUE,pathlen:0" -addext "keyUsage=critical,keyCertSign,cRLSign" -out clients-ca.pem
fi
for who in api hub deep-scan; do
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
if [[ -f "$CERTS/ca.pem" ]]; then cat "$CERTS/ca.pem" >>client-ca.pem; fi

# Generated once: storage encrypted under the key, and AppRole ids set at the
# first start, must survive a rerun of this script.
[[ -f unseal.key ]] || openssl rand -out unseal.key 32
for f in api-role-id api-secret-id hub-role-id hub-secret-id deep-scan-role-id deep-scan-secret-id ops-admin-role-id ops-admin-secret-id pg-password; do
  # No trailing newline: OpenBao's self-init reads the file as is.
  [[ -f $f ]] || openssl rand -hex 24 | tr -d '\n' >"$f"
done
# OpenBao's Postgres client (pgx) reads the password from PGPASSFILE.
printf 'db_postgres:5432:kodus_openbao:openbao:%s\n' "$(cat pg-password)" >pgpass
# Files only: the hub's directory keeps its 0700.
find . -maxdepth 1 -type f -exec chmod 600 {} +

# What the API (API_RUNTIME_OPENBAO_*) reads, where every service mounts; what the hub (RUNTIME_OPENBAO_*) reads, where only it does.
for f in ca.pem api-role-id api-secret-id api-client.pem api-client.key; do cp "$f" "$CLIENT/$f"; done
for f in hub-role-id hub-secret-id hub-client.pem hub-client.key; do cp "$f" "$HUB/$f"; done
chmod 600 "$HUB"/*
# Deep Scan's AppRole goes to its own directory, which the worker mounts alone.
for f in ca.pem deep-scan-role-id deep-scan-secret-id deep-scan-client.pem deep-scan-client.key; do cp "$f" "$DEEP_SCAN/$f"; done
cat >"$DEEP_SCAN/deep-scan.env" <<ENV
API_DEEP_SCAN_OPENBAO_ADDR=https://runtime-openbao:8200
API_DEEP_SCAN_OPENBAO_TRANSIT_MOUNT=deep-scan-transit
API_DEEP_SCAN_OPENBAO_CA_FILE=/certs/openbao-deep-scan/ca.pem
API_DEEP_SCAN_OPENBAO_ROLE_ID_FILE=/certs/openbao-deep-scan/deep-scan-role-id
API_DEEP_SCAN_OPENBAO_SECRET_ID_FILE=/certs/openbao-deep-scan/deep-scan-secret-id
API_DEEP_SCAN_OPENBAO_CLIENT_CERT_FILE=/certs/openbao-deep-scan/deep-scan-client.pem
API_DEEP_SCAN_OPENBAO_CLIENT_KEY_FILE=/certs/openbao-deep-scan/deep-scan-client.key
ENV
chmod 600 "$DEEP_SCAN"/*
cd "$CLIENT"
cat >api.env <<ENV
API_RUNTIME_OPENBAO_ADDR=https://runtime-openbao:8200
API_RUNTIME_OPENBAO_MOUNT=runtime-kv
API_RUNTIME_OPENBAO_CA_FILE=/certs/openbao/ca.pem
API_RUNTIME_OPENBAO_ROLE_ID_FILE=/certs/openbao/api-role-id
API_RUNTIME_OPENBAO_SECRET_ID_FILE=/certs/openbao/api-secret-id
API_RUNTIME_OPENBAO_CLIENT_CERT_FILE=/certs/openbao/api-client.pem
API_RUNTIME_OPENBAO_CLIENT_KEY_FILE=/certs/openbao/api-client.key
ENV
# The hub's side (RUNTIME_OPENBAO_* for apps/runtime, paths as its container sees them).
cat >hub.env <<ENV
RUNTIME_OPENBAO_ADDR=https://runtime-openbao:8200
RUNTIME_OPENBAO_MOUNT=runtime-kv
RUNTIME_OPENBAO_CA_FILE=/certs/openbao/ca.pem
RUNTIME_OPENBAO_ROLE_ID_FILE=/openbao-hub/hub-role-id
RUNTIME_OPENBAO_SECRET_ID_FILE=/openbao-hub/hub-secret-id
RUNTIME_OPENBAO_CLIENT_CERT_FILE=/openbao-hub/hub-client.pem
RUNTIME_OPENBAO_CLIENT_KEY_FILE=/openbao-hub/hub-client.key
ENV
chmod 600 ./*
echo "OpenBao dev material written to $SERVER (server), $HUB (hub) and $CLIENT (API); values were not printed"
