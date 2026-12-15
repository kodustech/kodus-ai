#!/usr/bin/env bash
# Runs ON the droplet. Turns on the sso_config row of one org.
#
# The API stores a new SSO config switched off and only switches it on after a
# successful /sso-config/test session with verified domains (both covered by
# unit tests). A switched-off config does not start or finish a SAML login, so
# the browser scenarios switch it on directly in the row.
#
# Usage: ORG_ID=<uuid> bash activate-sso-config.sh
set -euo pipefail

: "${ORG_ID:?ORG_ID is required}"
if ! [[ "${ORG_ID}" =~ ^[0-9a-fA-F-]{36}$ ]]; then
    echo "error: ORG_ID '${ORG_ID}' is not a uuid" >&2
    exit 1
fi

# Discover the postgres container + connection from the installer .env rather
# than hardcoding the installer's container name.
PG_CONTAINER=$(docker ps --format '{{.Names}}' | grep -E '_postgres$|kodus[_-]postgres' | head -1)
PG_USER=$(grep -E '^API_PG_DB_USERNAME=' /opt/kodus-installer/.env | head -1 | cut -d= -f2-)
PG_DB=$(grep -E '^API_PG_DB_DATABASE=' /opt/kodus-installer/.env | head -1 | cut -d= -f2-)
if [ -z "${PG_CONTAINER}" ] || [ -z "${PG_USER}" ] || [ -z "${PG_DB}" ]; then
    echo "error: could not resolve PG container/user/db (container='${PG_CONTAINER}' user='${PG_USER}' db='${PG_DB}')" >&2
    exit 1
fi

docker exec -i "${PG_CONTAINER}" psql -U "${PG_USER}" -d "${PG_DB}" -v ON_ERROR_STOP=1 -q <<SQL
UPDATE sso_config SET active = true WHERE organization_id = '${ORG_ID}';
SQL

ACTIVE=$(docker exec -i "${PG_CONTAINER}" psql -U "${PG_USER}" -d "${PG_DB}" -At -c \
    "SELECT active FROM sso_config WHERE organization_id = '${ORG_ID}';")
if [ "${ACTIVE}" != "t" ]; then
    echo "error: sso_config.active is '${ACTIVE}' after update (expected 't')" >&2
    exit 1
fi
echo "==> sso_config active for org ${ORG_ID}" >&2
