#!/usr/bin/env bash
# Adds (or updates) the SEPARATE Firecracker test pool `boat-dev-fc` on the dev stack, without touching `boat-dev`.
# See docs/runtime/dev-boat.md "Firecracker test pool (M0)". The stack must already be up (scripts/runtime/dev-boat-up.sh).
#
# Usage: scripts/runtime/dev-boat-fc-pool.sh --cell-base <kodus-cell-...-fc-vN> --org <uuid>[,<uuid>] [--image-store <https://...>] [--dry-run]
#        scripts/runtime/dev-boat-fc-pool.sh --cordon | --uncordon [--dry-run]   # stop / resume making hosts in the pool (rollback, no apply)
# --org must be the same org list boat-dev has. --dry-run renders the pool file to a temp dir and prints the commands.
# What it does, in order: renders .runtime-certs/pools/boat-dev-fc.yaml from boat-dev/boat-dev-fc.yaml.tmpl; `runtime-fleet apply -f`
# that one file (the fleet container already runs, nothing is restarted); checks runtime.runtime_host_pools has the pool with the
# base and that boat-dev's spec_hash did not change.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TPL="$ROOT/scripts/runtime/dev-boat/boat-dev-fc.yaml.tmpl"
CERTS="$ROOT/.runtime-certs"
BASE="" ORGS="" IMAGE_STORE="" DRY=0 ACTION=apply
UUID_RE='^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'

die() { echo "dev-boat-fc-pool: $*" >&2; exit 1; }
step() { echo "==> $*"; }
while [[ $# -gt 0 ]]; do
  case "$1" in
    --cell-base) BASE="${2:-}"; shift 2 ;;
    --org) ORGS="${2:-}"; shift 2 ;;
    --image-store) IMAGE_STORE="${2:-}"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    --cordon) ACTION=cordon; shift ;;
    --uncordon) ACTION=uncordon; shift ;;
    -h|--help) sed -n 2,10p "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
done

psql_runtime() { docker exec -i db_postgres sh -c 'psql -U "$POSTGRES_USER" -d kodus_runtime -Atq'; }

if [[ "$ACTION" != apply ]]; then
  VALUE="NULL"
  [[ "$ACTION" = cordon ]] && VALUE="now()"
  SQL="UPDATE runtime.runtime_host_pools SET cordoned_at = $VALUE WHERE pool_id = 'boat-dev-fc' RETURNING pool_id || ' cordoned_at=' || coalesce(cordoned_at::text, 'null');"
  if [[ $DRY -eq 1 ]]; then echo "would run in kodus_runtime: $SQL"; exit 0; fi
  OUT="$(psql_runtime <<<"$SQL")"
  [[ -n "$OUT" ]] || die "no pool boat-dev-fc in runtime.runtime_host_pools"
  echo "$OUT"
  exit 0
fi

[[ "$BASE" =~ ^kodus-cell-[a-z0-9-]+-fc-v[0-9]+$ ]] || die "--cell-base must be a firecracker base: kodus-cell-...-fc-vN (a gvisor base would make a pool that never runs microVMs)"
[[ -n "$ORGS" ]] || die "--org <uuid>[,<uuid>] is required (the same orgs boat-dev admits)"
[[ -z "$IMAGE_STORE" || "$IMAGE_STORE" =~ ^https://[^[:space:]]+$ ]] || die "--image-store must be an https:// endpoint"
ORGS="${ORGS// /}"
IFS=, read -r -a ORG_ARR <<<"$ORGS"
for o in "${ORG_ARR[@]}"; do [[ "$o" =~ $UUID_RE ]] || die "not a uuid: $o"; done
ORGS_LIST="${ORGS//,/, }"
IMAGE_STORE_BLOCK=""
if [[ -n "$IMAGE_STORE" ]]; then
  IMAGE_STORE_BLOCK="imageStore:
  provider: oci-registry
  endpoint: $IMAGE_STORE
  prefix: kodus-ci
  service: kodus-image-store
  tokenTtlSeconds: 600"
fi

render() { # out
  local c
  c="$(cat "$TPL")"
  c="${c//@@BOAT_FC_CELL_BASE@@/$BASE}"
  c="${c//@@ORGS@@/$ORGS_LIST}"
  c="${c//@@IMAGE_STORE@@/$IMAGE_STORE_BLOCK}"
  printf '%s\n' "$c" >"$1"
}
APPLY='set -a && . /certs/container.env && . /certs/fleet.env && set +a && node -r ts-node/register/transpile-only -r tsconfig-paths/register apps/runtime/src/fleet/main.ts apply -f /certs/pools/boat-dev-fc.yaml'

if [[ $DRY -eq 1 ]]; then
  OUT="$(mktemp -d)"
  render "$OUT/boat-dev-fc.yaml"
  step "dry run: rendered to $OUT/boat-dev-fc.yaml; nothing else was touched"
  echo "would: write $CERTS/pools/boat-dev-fc.yaml"
  echo "would: docker exec kodus_runtime_fleet sh -c \"$APPLY\""
  echo "would: verify runtime.runtime_host_pools has boat-dev-fc with base $BASE and boat-dev's spec_hash unchanged"
  exit 0
fi

[[ -f "$CERTS/container.env" && -f "$CERTS/fleet.env" ]] || die "$CERTS has no container.env and fleet.env: run scripts/runtime/dev-boat-up.sh first"
docker ps --format '{{.Names}}' | grep -qx kodus_runtime_fleet || die "kodus_runtime_fleet is not running: run scripts/runtime/dev-boat-up.sh first"
BEFORE="$(psql_runtime <<<"SELECT spec_hash FROM runtime.runtime_host_pools WHERE pool_id='boat-dev';" | tr -d '[:space:]')"
step "writing .runtime-certs/pools/boat-dev-fc.yaml (base $BASE)"
mkdir -p "$CERTS/pools"
render "$CERTS/pools/boat-dev-fc.yaml"
step "applying only that file"
docker exec kodus_runtime_fleet sh -c "$APPLY"
HIT="$(psql_runtime <<<"SELECT count(*) FROM runtime.runtime_host_pools WHERE pool_id='boat-dev-fc' AND spec::text LIKE '%$BASE%';" | tr -d '[:space:]')"
[[ "${HIT:-0}" -ge 1 ]] || die "the DB has no pool boat-dev-fc with base $BASE after apply"
AFTER="$(psql_runtime <<<"SELECT spec_hash FROM runtime.runtime_host_pools WHERE pool_id='boat-dev';" | tr -d '[:space:]')"
[[ "$BEFORE" == "$AFTER" ]] || die "boat-dev's spec hash changed ($BEFORE -> $AFTER): this script must not touch it"
step "verified: boat-dev-fc has base $BASE; boat-dev is unchanged (spec_hash ${AFTER:-none})"
echo "Next: set RUNTIME_MICROVM_REPOS=<owner/repo> for the worker and restart it (docs/runtime/dev-boat.md)."
