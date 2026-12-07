#!/usr/bin/env bash
# Brings an existing OpenBao to the current claim-token setup
# (docker/openbao/config/initialize.hcl only runs on empty storage): the static
# claim policies, the runtime-claim token role allowing only them (its old
# allowed_policies_glob is emptied), the hub's policy without policy writes,
# and removal of the per-org/per-binding policies and of the shared injector
# AppRole and policy that read every org's secrets.
#
# It is `scripts/runtime/openbao-admin.sh apply`, with the admin AppRole
# (BAO_ADDR, BAO_CACERT, BAO_ADMIN_ROLE_ID_FILE, BAO_ADMIN_SECRET_ID_FILE).
# A store self-initialized before the admin AppRole existed has no root token,
# no recovery keys and no identity that may change a policy: nothing can
# migrate it in place. Re-create it (docs/runtime/sandbox.md "Operating
# OpenBao"). Nothing here reads or prints a secret.
# Usage: scripts/runtime/openbao-claim-tokens-migrate.sh [policies-dir]
set -euo pipefail
exec "$(dirname "$0")/openbao-admin.sh" apply "$@"
