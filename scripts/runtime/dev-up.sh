#!/usr/bin/env bash
# One command to run the Kody Runtime dev stack on a VM whose Runs execute on agent37 VMs.
# See docs/runtime/dev-agent37.md. Idempotent: a re-run rewrites the files and applies the pool again.
#
# Usage: scripts/runtime/dev-up.sh --public-host <ip-or-dns> [--org <uuid>[,<uuid>]]
#          [--agent37-key-file <path>] [--image-store <endpoint> | --no-image-store] [--fleet-dir <dir>] [--no-billing]
#          [--skip-llm-check] [--cell-base <agent37 template>] [--dry-run]
# The agent37 key comes from AGENT37_API_KEY in the environment, or from the file --agent37-key-file names (mode 600).
# It is never printed. This script never changes a cloud firewall: open TCP 3410 yourself (the last lines say so).
# With neither image store flag, a re-run keeps the image store the applied pool already has: without one, no build
# exports the build cache, and every template and default-branch setup says "the build cache was not saved".
# The cell base every host boots from: an agent37 template built by scripts/runtime/dev-agent37/build-cell-base.sh.
CELL_BASE=kodus-cell-dev
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TPL="$ROOT/scripts/runtime/dev-agent37"
CERTS="$ROOT/.runtime-certs"
FLEET_DIR="${HOME}/fleet"
PUBLIC_HOST="" ORGS="" IMAGE_STORE="" NO_IMAGE_STORE=0 DRY=0 BILLING=1 SKIP_LLM=0 A37_KEY_FILE=""

die() { echo "dev-up: $*" >&2; exit 1; }
step() { echo "==> $*"; }
while [[ $# -gt 0 ]]; do
  case "$1" in
    --public-host) PUBLIC_HOST="${2:-}"; shift 2 ;;
    --org) ORGS="${2:-}"; shift 2 ;;
    --image-store) IMAGE_STORE="${2:-}"; shift 2 ;;
    --no-image-store) NO_IMAGE_STORE=1; shift ;;
    --fleet-dir) FLEET_DIR="${2:-}"; shift 2 ;;
    --no-billing) BILLING=0; shift ;;
    --skip-llm-check) SKIP_LLM=1; shift ;;
    --cell-base) CELL_BASE="${2:-}"; shift 2 ;;
    --agent37-key-file) A37_KEY_FILE="${2:-}"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) sed -n 2,11p "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
done

[[ -n "$PUBLIC_HOST" ]] || die "--public-host <ip-or-dns> is required"
[[ "$CELL_BASE" =~ ^kodus-cell-[a-z0-9][a-z0-9-]{0,51}$ ]] || die "--cell-base must be an agent37 template named kodus-cell-..."
POOL_NAME=agent37-dev; POOL_TPL=agent37-dev.yaml.tmpl
[[ "$PUBLIC_HOST" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]] || die "--public-host must be an IP or a DNS name, no scheme or port"
[[ -z "$IMAGE_STORE" || "$IMAGE_STORE" =~ ^https://[^[:space:]]+$ ]] || die "--image-store must be an https:// endpoint"
[[ -z "$IMAGE_STORE" || $NO_IMAGE_STORE -eq 0 ]] || die "--image-store and --no-image-store exclude each other"
UUID_RE='^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'

DC=(docker compose -f docker-compose.dev.yml)
[[ $BILLING -eq 1 && -f "$ROOT/docker-compose.billing.yml" ]] && DC+=(-f docker-compose.billing.yml)
DC+=(-f "$FLEET_DIR/compose.fleet.yml" -f "$FLEET_DIR/compose.web-origin.yml" --profile runtime --profile runtime-fleet --profile runtime-secrets)
# runtime-openbao runs as the host user so it reads the 0600 files dev-openbao.sh writes.
export RUNTIME_OPENBAO_UID="$(id -u)"
cd "$ROOT"

ORG_SQL="SELECT id || E'\\t' || name FROM organizations ORDER BY name;"
# Product tables (organizations, ...) live in $POSTGRES_DB; Runtime tables (runtime.*) live in the kodus_runtime database.
psql_dev() { docker exec -i db_postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atq' ; }
psql_runtime() { docker exec -i db_postgres sh -c 'psql -U "$POSTGRES_USER" -d kodus_runtime -Atq' ; }

# env_set NAME: true when NAME has a non-empty value in .env / .env.local (the last definition wins, as in compose).
# It prints nothing, so no value reaches the terminal or a log.
env_set() {
  local name="$1" f line v="" found=0
  for f in .env .env.local; do
    [[ -f "$f" ]] || continue
    line="$(grep -E "^${name}=" "$f" | tail -n 1 || true)"
    [[ -n "$line" ]] || continue
    found=1; v="${line#*=}"; v="${v%\"}"; v="${v#\"}"; v="${v%\'}"; v="${v#\'}"
  done
  [[ $found -eq 1 && -n "$v" ]]
}
env_value_is() { # NAME VALUE: true when the effective value equals VALUE (used for the provider name only)
  local f line v=""
  for f in .env .env.local; do
    [[ -f "$f" ]] || continue
    line="$(grep -E "^$1=" "$f" | tail -n 1 || true)"; [[ -n "$line" ]] && v="${line#*=}"
  done
  v="${v%\"}"; v="${v#\"}"; [[ "$v" == "$2" ]]
}

# The Runtime planner calls the product LLM gateway on kodus-api, which uses the org BYOK or, without one,
# the env model. Without either, the first Run dies with AUTH_INVALID. Checks variable NAMES only.
llm_preflight() {
  local prov="" p
  for p in openai openai_compatible anthropic anthropic_compatible google_gemini google_vertex; do
    env_value_is API_LLM_PROVIDER "$p" && prov="$p"
  done
  if ! env_set API_LLM_PROVIDER; then
    die "no LLM for the Runtime: API_LLM_PROVIDER is empty in .env/.env.local. Set API_LLM_PROVIDER (+ API_LLM_API_KEY, and API_LLM_BASE_URL for *_compatible providers) there, or configure a BYOK model on the org in the UI and re-run with --skip-llm-check. A dev key may be out of credit: use a provider that works."
  fi
  [[ -n "$prov" ]] || die "API_LLM_PROVIDER has an unknown value (see .env.example for the allowed ones)"
  local fallback=""
  case "$prov" in
    anthropic) fallback=API_ANTHROPIC_API_KEY ;;
    openai|openai_compatible) fallback=API_OPEN_AI_API_KEY ;;
    google_gemini) fallback=API_GOOGLE_AI_API_KEY ;;
    google_vertex) fallback=API_VERTEX_AI_API_KEY ;;
  esac
  if [[ "$prov" != google_vertex ]] && ! env_set API_LLM_API_KEY && { [[ -z "$fallback" ]] || ! env_set "$fallback"; }; then
    die "API_LLM_PROVIDER=$prov but no key: set API_LLM_API_KEY${fallback:+ (or $fallback)} in .env/.env.local"
  fi
  if [[ "$prov" == *_compatible ]] && ! env_set API_LLM_BASE_URL && ! { [[ "$prov" == openai_compatible ]] && env_set API_OPENAI_FORCE_BASE_URL; }; then
    die "API_LLM_PROVIDER=$prov needs API_LLM_BASE_URL in .env/.env.local"
  fi
  step "LLM preflight ok: provider $prov, key variable set (values not read)"
}

render() { # template out  (placeholders @@NAME@@ from the variables below)
  local c; c="$(cat "$1")"
  c="${c//@@PUBLIC_HOST@@/$PUBLIC_HOST}"; c="${c//@@FLEET_DIR@@/$FLEET_DIR}"
  c="${c//@@CELL_BASE@@/$CELL_BASE}"; c="${c//@@ORGS@@/$ORGS_LIST}"
  c="${c//@@IMAGE_STORE@@/$IMAGE_STORE_BLOCK}"
  c="${c//@@HUB_HOST@@/$HUB_HOST}"; c="${c//@@HUB_IP_ALLOW@@/$HUB_IP_ALLOW}"; c="${c//@@IMAGE_STORE_ALLOW@@/$IMAGE_STORE_ALLOW}"
  printf '%s\n' "$c" >"$2"
}

# The pool file: the template rendered, then its first document (the 4x32 class) appended once per other agent37 shape
# with only its name and size changed, so each shape's pool has its class and the network list is written once.
render_pools() { # template out
  render "$1" "$2"
  local cls shape; cls="$(awk '/^---$/{exit} {print}' "$2")"
  grep -q '^name: agent37-4x32-cell$' <<<"$cls" || die "the first document of $1 is not the agent37-4x32-cell class"
  for shape in 4x8 4x16 8x64; do
    printf -- '---\n%s\n' "$(sed -e "s/^name: agent37-4x32-cell\$/name: agent37-$shape-cell/" -e "s/^  size: 4x32\$/  size: $shape/" <<<"$cls")" >>"$2"
  done
}

# 1. Orgs ---------------------------------------------------------------------------------------
if [[ -z "$ORGS" ]]; then
  if [[ $DRY -eq 1 ]]; then ORGS="00000000-0000-0000-0000-000000000000"; step "orgs: would list them from the dev DB (placeholder in the dry run)"
  else
    step "no --org: listing organizations from the dev DB"
    docker ps --format '{{.Names}}' | grep -qx db_postgres || docker compose -f docker-compose.dev.yml up -d db_postgres >/dev/null 2>&1 || true
    LIST="$(psql_dev <<<"$ORG_SQL" 2>/dev/null || true)"
    [[ -n "$LIST" ]] || die "no organizations found (is the dev DB migrated and an org created?). Pass --org <uuid>"
    N="$(printf '%s\n' "$LIST" | wc -l | tr -d ' ')"
    if [[ "$N" -eq 1 ]]; then ORGS="${LIST%%$'\t'*}"; echo "only org: $ORGS"
    else printf '%s\n' "$LIST"; read -r -p "Org uuid(s), comma separated: " ORGS; fi
  fi
fi
ORGS="${ORGS// /}"
IFS=, read -r -a ORG_ARR <<<"$ORGS"
for o in "${ORG_ARR[@]}"; do [[ "$o" =~ $UUID_RE ]] || die "not a uuid: $o"; done
ORGS_LIST="${ORGS//,/, }"
# A re-run without --image-store must not drop the store the pool already has: the pool is applied whole, so its
# imageStore block would go, the hub would grant no claim a build cache, and builds would neither import nor export it.
IMAGE_STORE_KEPT=0
if [[ -z "$IMAGE_STORE" && $NO_IMAGE_STORE -eq 0 && $DRY -eq 0 ]]; then
  if docker ps --format '{{.Names}}' 2>/dev/null | grep -qx db_postgres; then
    APPLIED="$(psql_runtime <<<"SELECT spec->'imageStore'->>'endpoint' FROM runtime.runtime_host_pools WHERE pool_id='$POOL_NAME';" 2>/dev/null | tr -d '[:space:]' || true)"
    if [[ "$APPLIED" =~ ^https://[^[:space:]]+$ ]]; then
      IMAGE_STORE="$APPLIED"; IMAGE_STORE_KEPT=1
      step "keeping the image store the applied pool $POOL_NAME has (--no-image-store drops it)"
    fi
  else
    step "db_postgres is not running: the applied pool's image store cannot be read; pass --image-store to keep one"
  fi
fi
# The store by name: a seeding setup's builder reaches it through the cell's egress proxy, which refuses an IP address,
# so an IP endpoint never gets the build cache (each export spent minutes and failed unseen). Checked after the keep
# above, so a kept IP endpoint is caught too.
if [[ -n "$IMAGE_STORE" ]]; then
  STORE_NAME="${IMAGE_STORE#https://}"; STORE_NAME="${STORE_NAME%%/*}"
  STORE_ADDR="${STORE_NAME%%:*}"
  if [[ "$STORE_ADDR" =~ ^[0-9]+(\.[0-9]+){3}$ || "$STORE_NAME" == \[* ]]; then
    die "--image-store must name its host, not an IP (for example https://store.${STORE_ADDR//./-}.sslip.io behind the same registry): the builder reaches the store through the cell egress proxy, which refuses IP addresses"
  fi
fi
IMAGE_STORE_BLOCK=""
if [[ -n "$IMAGE_STORE" ]]; then
  IMAGE_STORE_BLOCK="imageStore:
  provider: oci-registry
  endpoint: $IMAGE_STORE
  prefix: kodus-ci
  service: kodus-image-store
  tokenTtlSeconds: 600"
fi
# The pool's agent37 network allow list (agent37-dev.yaml.tmpl) names the hub and the image store by host: lowercase,
# no scheme, port or path (libs/runtime/fleet/pool.ts AGENT37_NETWORK_ENTRY).
HUB_HOST="$(printf '%s' "$PUBLIC_HOST" | tr '[:upper:]' '[:lower:]')"
# agent37's fence also matches the address a host connects to: when --public-host is a name, its IPv4 goes on the list too,
# or a new host's cell gets connection refused on the hub's :3410 and never registers.
HUB_IP_ALLOW=""
if [[ ! "$HUB_HOST" =~ ^[0-9]+(\.[0-9]+){3}$ ]]; then
  HUB_IP="$(getent ahostsv4 "$HUB_HOST" 2>/dev/null | awk 'NR==1{print $1}')"
  [[ -n "$HUB_IP" ]] || HUB_IP="$(python3 -c 'import socket,sys; print(socket.gethostbyname(sys.argv[1]))' "$HUB_HOST" 2>/dev/null || true)"
  [[ "$HUB_IP" =~ ^[0-9]+(\.[0-9]+){3}$ ]] || die "--public-host $HUB_HOST does not resolve to an IPv4 address; the pool's allow list needs the hub's IP"
  HUB_IP_ALLOW="      - $HUB_IP"
fi
IMAGE_STORE_ALLOW=""
if [[ -n "$IMAGE_STORE" ]]; then
  STORE_HOST="${IMAGE_STORE#https://}"; STORE_HOST="${STORE_HOST%%/*}"; STORE_HOST="${STORE_HOST%%:*}"
  STORE_HOST="$(printf '%s' "$STORE_HOST" | tr '[:upper:]' '[:lower:]')"
  [[ -n "$STORE_HOST" ]] || die "--image-store has no host"
  IMAGE_STORE_ALLOW="      # The image store (--image-store): the cell pulls and pushes the build cache there.
      - $STORE_HOST"
  # Its address too, as for the hub above (agent37's fence matches it), unless the hub's entries already hold it.
  STORE_IP="$(getent ahostsv4 "$STORE_HOST" 2>/dev/null | awk 'NR==1{print $1}')"
  if [[ "$STORE_IP" =~ ^[0-9]+(\.[0-9]+){3}$ && "$STORE_IP" != "$HUB_HOST" && "      - $STORE_IP" != "$HUB_IP_ALLOW" ]]; then
    IMAGE_STORE_ALLOW="$IMAGE_STORE_ALLOW
      - $STORE_IP"
  fi
fi

# 2. Dry run: render to a temp dir and stop ------------------------------------------------------
if [[ $DRY -eq 1 ]]; then
  OUT="$(mktemp -d)"
  render "$TPL/compose.fleet.yml.tmpl" "$OUT/compose.fleet.yml"
  render "$TPL/compose.web-origin.yml.tmpl" "$OUT/compose.web-origin.yml"
  render_pools "$TPL/$POOL_TPL" "$OUT/$POOL_NAME.yaml"
  step "dry run: rendered to $OUT (compose.fleet.yml, compose.web-origin.yml, $POOL_NAME.yaml); nothing else was touched"
  echo "would: 1. write $FLEET_DIR/provider.env (mode 600) with the agent37 key from ${A37_KEY_FILE:-AGENT37_API_KEY}"
  echo "would: 2. run scripts/runtime/dev-ca.sh .runtime-certs (hub SAN $PUBLIC_HOST) if the certs are missing or the host changed"
  echo "would: 2b. run scripts/runtime/dev-openbao.sh .runtime-certs if .runtime-certs/openbao/api.env (with API_RUNTIME_OPENBAO_ADDR) or .runtime-openbao/unseal.key is missing, and start runtime-openbao (profile runtime-secrets)"
  echo "would: 3. write $FLEET_DIR/compose.fleet.yml and compose.web-origin.yml, and .runtime-certs/pools/$POOL_NAME.yaml"
  if [[ -n "$IMAGE_STORE" ]]; then echo "would: 3b. give the pool the image store --image-store names"
  elif [[ $NO_IMAGE_STORE -eq 1 ]]; then echo "would: 3b. give the pool no image store (--no-image-store)"
  else echo "would: 3b. keep the image store the applied pool $POOL_NAME has, if it has one"; fi
  if [[ $SKIP_LLM -eq 1 ]]; then echo "would: 4. skip the LLM preflight (--skip-llm-check)"
  else echo "would: 4. LLM preflight: API_LLM_PROVIDER and its key set in .env/.env.local (names only), else stop"; fi
  echo "would: 5. ${DC[*]} up -d, then restart kodus_runtime_hub, kodus_runtime_worker and kodus_runtime_fleet (they run mounted code; up -d does not recreate them) and wait for the hub"
  echo "would: 6. set release_track=alpha on ${ORGS} (kodus DB); run runtime-fleet apply -f /certs/pools/$POOL_NAME.yaml"
  echo "would: 7. verify runtime.runtime_host_pools (kodus_runtime DB) has an agent37 pool with base $CELL_BASE"
  echo "would: 8. print the next steps (open TCP 3410 yourself; the script never edits a firewall)"
  exit 0
fi

command -v docker >/dev/null || die "docker is required"
command -v openssl >/dev/null || die "openssl is required"

# 3. agent37 key -> $FLEET_DIR/provider.env (mode 600, never echoed) ------------------------------------------------
step "writing $FLEET_DIR/provider.env (agent37 key)"
KEY="${AGENT37_API_KEY:-}"
if [[ -z "$KEY" && -n "$A37_KEY_FILE" ]]; then [[ -r "$A37_KEY_FILE" ]] || die "cannot read --agent37-key-file"; KEY="$(tr -d '[:space:]' <"$A37_KEY_FILE")"; fi
[[ -n "$KEY" ]] || die "no agent37 key: export AGENT37_API_KEY or pass --agent37-key-file <path>"
[[ "$KEY" =~ ^[[:graph:]]+$ && "$KEY" != *\'* && "$KEY" != *\"* && "$KEY" != *\$* ]] || die "the agent37 key has characters that cannot be written safely"
mkdir -p "$FLEET_DIR"; chmod 700 "$FLEET_DIR"
rm -f "$FLEET_DIR/provider.env"
( umask 077; cat >"$FLEET_DIR/provider.env" <<ENV
RUNTIME_AGENT37_API_KEY=$KEY
ENV
)
chmod 600 "$FLEET_DIR/provider.env"
unset KEY

# 4. Certs ----------------------------------------------------------------------------------------
if [[ ! -f "$CERTS/container.env" || ! -f "$CERTS/fleet.env" || "$(cat "$CERTS/hub-sans" 2>/dev/null || true)" != "$PUBLIC_HOST" ]]; then
  step "generating the runtime certs (hub names: runtime-hub $PUBLIC_HOST)"
  RUNTIME_HUB_SANS="runtime-hub $PUBLIC_HOST" "$ROOT/scripts/runtime/dev-ca.sh" "$CERTS" cell-dev-1
  printf '%s\n' "$PUBLIC_HOST" >"$CERTS/hub-sans"
else step "runtime certs already match $PUBLIC_HOST"; fi
if [[ -n "$IMAGE_STORE" ]]; then
  [[ -f "$CERTS/image-store-signing.key" ]] || ( umask 077; openssl ecparam -name prime256v1 -genkey -noout | openssl pkcs8 -topk8 -nocrypt -out "$CERTS/image-store-signing.key" )
  grep -q '^RUNTIME_IMAGE_STORE_SIGNING_KEY=' "$CERTS/container.env" || printf 'RUNTIME_IMAGE_STORE_SIGNING_KEY=/certs/image-store-signing.key\n' >>"$CERTS/container.env"
fi

# The Runtime's secret store (docs/runtime/sandbox.md "Secrets: OpenBao"): generated once, kept on reruns (its storage
# is encrypted under the unseal key it holds).
# Rerun as well when the server half is missing: an earlier layout kept it (the ops-admin AppRole included) under .runtime-certs,
# and when api.env still names the API's variables RUNTIME_OPENBAO_* (they are API_RUNTIME_OPENBAO_* now).
# And when the hub's AppRole is still in the directory every service mounts (it is in .runtime-openbao/hub now, runtime-hub's alone).
if [[ -f "$CERTS/openbao/api.env" && -f "$ROOT/.runtime-openbao/unseal.key" && -f "$ROOT/.runtime-openbao/hub/hub-secret-id" && ! -e "$CERTS/openbao/hub-secret-id" ]] && grep -q '^API_RUNTIME_OPENBAO_ADDR=' "$CERTS/openbao/api.env"; then step "OpenBao material already present"
else step "generating the OpenBao material"; "$ROOT/scripts/runtime/dev-openbao.sh" "$CERTS"; fi

# 5. Compose overrides and pool file ----------------------------------------------------------------
step "writing the compose overrides and the pool file (agent37, base $CELL_BASE)"
render "$TPL/compose.fleet.yml.tmpl" "$FLEET_DIR/compose.fleet.yml"
render "$TPL/compose.web-origin.yml.tmpl" "$FLEET_DIR/compose.web-origin.yml"
mkdir -p "$CERTS/pools"
render_pools "$TPL/$POOL_TPL" "$CERTS/pools/$POOL_NAME.yaml"
[[ -f .env ]] || { [[ -f .env.example ]] && cp .env.example .env && step "created .env from .env.example"; }
if [[ $SKIP_LLM -eq 1 ]]; then step "LLM preflight skipped: the org needs a working BYOK model"; else llm_preflight; fi

# 6. Start, wait, apply -----------------------------------------------------------------------------
step "starting the stack (the first build takes a while)"
"${DC[@]}" up -d
# The runtime services and the API/worker run the mounted code and their compose definition does not
# change between runs, so `up -d` leaves an old process running. Restart them so they load the current code.
step "restarting the services that run mounted code"
SINCE="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
docker restart kodus_runtime_hub kodus_runtime_worker kodus_runtime_fleet >/dev/null
for c in kodus_api kodus_worker; do [[ -n "$(docker ps -q -f "name=^${c}$")" ]] && docker restart "$c" >/dev/null; done
step "waiting for the hub"
for _ in $(seq 1 120); do docker logs --since "$SINCE" kodus_runtime_hub 2>&1 | grep -q 'runtime-hub listening' && break; sleep 5; done
docker logs --since "$SINCE" kodus_runtime_hub 2>&1 | grep -q 'runtime-hub listening' || die "the hub did not log 'runtime-hub listening' in 10 minutes: docker logs kodus_runtime_hub"
for c in kodus_runtime_fleet kodus_runtime_worker; do
  for _ in $(seq 1 60); do [[ "$(docker inspect -f '{{.State.Running}}' "$c" 2>/dev/null)" == true ]] && break; sleep 5; done
  [[ "$(docker inspect -f '{{.State.Running}}' "$c" 2>/dev/null)" == true ]] || die "$c is not running: docker logs $c"
done

step "setting the alpha release track on the org(s)"
IDS="'${ORGS//,/\',\'}'"
for _ in $(seq 1 60); do
  psql_dev <<<"UPDATE organizations SET release_track='alpha' WHERE id IN ($IDS);" >/dev/null 2>&1 && break; sleep 5
done

step "applying the pool"
docker exec kodus_runtime_fleet sh -c "set -a && . /certs/container.env && . /certs/fleet.env && set +a && node -r ts-node/register/transpile-only -r tsconfig-paths/register apps/runtime/src/fleet/main.ts apply -f /certs/pools/$POOL_NAME.yaml"
HIT="$(psql_runtime <<<"SELECT count(*) FROM runtime.runtime_host_pools WHERE provider='agent37' AND spec::text LIKE '%$CELL_BASE%';" | tr -d '[:space:]')"
[[ "${HIT:-0}" -ge 1 ]] || die "the DB has no agent37 pool with base $CELL_BASE after apply"
step "verified: an agent37 pool with base $CELL_BASE is in runtime.runtime_host_pools"
STORED="$(psql_runtime <<<"SELECT count(*) FROM runtime.runtime_host_pools WHERE pool_id='$POOL_NAME' AND spec ? 'imageStore';" | tr -d '[:space:]')"
if [[ -n "$IMAGE_STORE" ]]; then
  [[ "${STORED:-0}" -ge 1 ]] || die "the pool $POOL_NAME has no imageStore after apply"
  step "verified: the pool $POOL_NAME has an image store$([[ $IMAGE_STORE_KEPT -eq 1 ]] && echo ' (kept from the applied pool)')"
else
  echo "dev-up: warning: the pool $POOL_NAME has no image store. No claim is granted a build cache, so every template and default-branch setup says \"the build cache was not saved\" and PR builds start cold. Re-run with --image-store <endpoint> to give it one." >&2
fi

cat <<NEXT

Next steps (manual):
  1. Open inbound TCP 3410 on this VM for the agent37 hosts (a dedicated security group, see docs/runtime/dev-agent37.md). This script does not touch cloud firewalls.
  2. Open the UI: http://$PUBLIC_HOST:3000
  3. In the repo's environment settings, set the machine size (medium for heavy apps; base and PR then get separate hosts).
  4. Comment "@kody runtime" on a PR of a connected repo.
Re-run this script after editing a template or bumping CELL_BASE: editing the pool file alone applies nothing.
NEXT
