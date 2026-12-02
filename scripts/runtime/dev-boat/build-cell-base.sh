#!/usr/bin/env bash
# Builds a new dev cell base snapshot on boat from an existing one, with a
# freshly built cell binary, so cell (Go) fixes reach the boat pool.
#
#   build-cell-base.sh --from <base> --to <new-name> [--build | --cell-binary <path>]
#                      [--allow-no-build-state] [--dry-run]
#
# Names are boat saved snapshots: kodus-cell-<release>-<backend>-vN
# (dev: kodus-cell-dev-<sha9>-gvisor-vN). --build is the default.
#
# Steps (each logs "== step N"): validate, build/locate the binary, create a
# throwaway host, rm -rf /home/user/stage (a base keeps the stage of its own
# build: a stale one installs the OLD binaries), push, install atomically into
# /opt/kodus-cell/current/bin/cell (previous kept as cell.prev), verify the
# binary on the host is the one built, check CELL_ARGS keeps -dev and
# -gvisor-build-state, preflight, rm stage again, stop, snapshot.
#
# Env: BOAT_HOME (HOME the boat CLI runs with; on macOS a long ssh socket path
# fails, use a short symlink such as /tmp/kb -> ~/Library/Application Support/ascii),
# BOAT_BIN (default boat). The script never deletes a snapshot (saved quota is
# 20) and never prints the boat key. On failure the host is left for
# inspection and the stop command is printed. After a good snapshot the host is
# stopped (a stopped host does not bill for compute; delete it with
# `boat delete --yes <id>` once the snapshot is listed, the script does not).
#
# Every boat call is one of boat_new, boat_exec, boat_push, boat_stop,
# boat_snapshot below: adjust the CLI syntax there only.
set -euo pipefail

BOAT_BIN=${BOAT_BIN:-boat}
BOAT_HOME=${BOAT_HOME:-$HOME}
NAME_RE='^kodus-cell-[a-z0-9-]+-v[0-9]+$'
MODULE=github.com/kodustech/kodus-ai/apps/runtime-cell
HOST_BIN=/opt/kodus-cell/current/bin/cell
STAGE=/home/user/stage
FROM="" TO="" BIN="" MODE=build DRY=0 ALLOW_NO_STATE=0
HOST_ID=""

usage() { sed -n '2,5p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }
log() { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*"; }
step() { printf '\n== step %s: %s\n' "$1" "$2"; }
fail_hint() {
  [ -n "$HOST_ID" ] && [ "$HOST_ID" != DRYRUN ] || return 0
  echo "the throwaway host $HOST_ID was left for inspection. To stop it: HOME=$BOAT_HOME $BOAT_BIN stop $HOST_ID" >&2
}
die() { echo "error: $*" >&2; fail_hint; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --from) FROM=${2:-}; shift 2 ;;
    --to) TO=${2:-}; shift 2 ;;
    --cell-binary) MODE=binary; BIN=${2:-}; shift 2 ;;
    --build) MODE=build; shift ;;
    --allow-no-build-state) ALLOW_NO_STATE=1; shift ;;
    --dry-run) DRY=1; shift ;;
    --host) USE_HOST=$2; shift 2 ;;
    -h|--help) usage ;;
    *) echo "unknown argument: $1" >&2; usage ;;
  esac
done

# ---- boat calls: the only place that knows the CLI syntax -------------------
boat() { HOME="$BOAT_HOME" command "$BOAT_BIN" --no-update "$@"; }   # command: never this function again
boat_new() { boat new --from "$FROM" --type large --no-env --name "build-$TO" --json; }
# boat exec answers one JSON object (stdout, stderr, exitCode): print the command's stdout, and its stderr to
# stderr, and return its exit code.
boat_exec() {
  local id=$1 out
  shift
  out=$(boat exec --json --timeout 300 "$id" -- "$@") || return $?
  printf '%s' "$out" | jq -r '.stdout // ""'
  printf '%s' "$out" | jq -r '.stderr // ""' >&2
  return "$(printf '%s' "$out" | jq -r '.exitCode // 1')"
}
boat_push() { boat scp "$2" "$1:$3"; }                          # id local-file remote-path (boat push copies directories only)
boat_stop() { boat stop "$1"; }
boat_snapshot() { boat snapshot "$1" "$2"; }                    # id name
# ------------------------------------------------------------------------------

# run <desc> <cmd...>: executes, or only prints under --dry-run.
run() {
  local desc=$1
  shift
  if [ "$DRY" = 1 ]; then log "would: $desc"; return 0; fi
  log "$desc"
  "$@"
}

step 1 "validate"
[[ "$FROM" =~ $NAME_RE ]] || die "--from must match $NAME_RE"
[[ "$TO" =~ $NAME_RE ]] || die "--to must match $NAME_RE"
[ "$FROM" != "$TO" ] || die "--from and --to are the same"
if [ "$MODE" = binary ]; then
  [ -n "$BIN" ] || die "--cell-binary needs a path"
  [ "$DRY" = 1 ] || [ -s "$BIN" ] || die "no such binary: $BIN"
fi
[ "$DRY" = 1 ] || command -v "$BOAT_BIN" >/dev/null || die "$BOAT_BIN not found"
log "from=$FROM to=$TO mode=$MODE boat-home=$BOAT_HOME dry-run=$DRY"

step 2 "cell binary"
ROOT=$(git rev-parse --show-toplevel 2>/dev/null || true)
SHA=$(git rev-parse --short=9 HEAD 2>/dev/null || echo unknown)
if [ -n "$ROOT" ] && [ -n "$(git status --porcelain -- apps/runtime-cell 2>/dev/null)" ]; then SHA="$SHA-dirty"; fi
VERSION="dev-base/$SHA"
if [ "$MODE" = build ]; then
  [ -n "$ROOT" ] || die "--build needs to run inside the repo"
  OUT=$(mktemp -d)/cell
  # Same flags as .github/workflows/runtime-cell-release.yml and the Dockerfile.
  if [ "$DRY" = 1 ]; then
    log "would build: cd apps/runtime-cell && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -buildvcs=true -ldflags '-s -w -buildid= -X $MODULE/internal/version.Version=$VERSION -X $MODULE/internal/version.Commit=$SHA' ./cmd/cell"
  else
    log "building $VERSION for linux/amd64"
    (cd "$ROOT/apps/runtime-cell" && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 GOFLAGS=-mod=readonly go build -trimpath -buildvcs=true \
      -ldflags "-s -w -buildid= -X $MODULE/internal/version.Version=$VERSION -X $MODULE/internal/version.Commit=$SHA" \
      -o "$OUT" ./cmd/cell) || die "go build failed"
    BIN=$OUT
  fi
fi
if [ "$DRY" = 1 ]; then
  LOCAL_SUM=DRYRUN
else
  LOCAL_SUM=$(shasum -a 256 "$BIN" 2>/dev/null || sha256sum "$BIN")
  LOCAL_SUM=${LOCAL_SUM%% *}
fi
log "binary: ${BIN:-<built at run time>} sha256=$LOCAL_SUM version-stamp=$([ "$MODE" = build ] && echo "$VERSION" || echo unknown)"

step 3 "create host from $FROM"
if [ -n "${USE_HOST:-}" ]; then
  HOST_ID=$USE_HOST
  log "using the existing host $HOST_ID (made from $FROM)"
elif [ "$DRY" = 1 ]; then
  log "would: boat new --from $FROM --type large --no-env --json"
  HOST_ID=DRYRUN
else
  J=$(boat_new) || die "boat new failed"
  # JSON lines (created, state..., ready): the id of the ready event.
  HOST_ID=$(printf '%s\n' "$J" | jq -r 'select(.event == "ready") | .id // empty' 2>/dev/null | tail -1 || true)
  [ -n "$HOST_ID" ] || die "could not read the host id from boat new output (adjust boat_new or this parse)"
  log "host $HOST_ID"
fi

step 4 "remove stale stage"
run "rm -rf $STAGE" boat_exec "$HOST_ID" sudo rm -rf "$STAGE"

step 5 "push binary to stage"
run "mkdir $STAGE" boat_exec "$HOST_ID" mkdir -p "$STAGE"
run "push ${BIN:-the built binary} -> $STAGE/cell" boat_push "$HOST_ID" "$BIN" "$STAGE/cell"

step 6 "install atomically (previous kept as cell.prev)"
INSTALL="set -e; d=\$(dirname $HOST_BIN); [ -e $HOST_BIN ] && sudo cp -p $HOST_BIN \$d/cell.prev; sudo install -m 0755 -o root -g root $STAGE/cell \$d/cell.new && sudo mv -f \$d/cell.new $HOST_BIN"
run "install into $HOST_BIN" boat_exec "$HOST_ID" bash -c "$INSTALL"

step 7 "verify the binary on the host"
if [ "$DRY" = 1 ]; then
  log "would: sha256sum $HOST_BIN equals the built one; $HOST_BIN -version starts with '$VERSION ($SHA)'"
else
  REMOTE_SUM=$(boat_exec "$HOST_ID" sudo sha256sum "$HOST_BIN") || die "sha256sum failed"
  REMOTE_SUM=${REMOTE_SUM%% *}
  [ "$REMOTE_SUM" = "$LOCAL_SUM" ] || die "host binary sha256 $REMOTE_SUM != built $LOCAL_SUM"
  GOT=$(boat_exec "$HOST_ID" sudo "$HOST_BIN" -version) || die "cell -version failed"
  log "cell -version: $GOT"
  if [ "$MODE" = build ]; then
    case "$GOT" in "$VERSION ($SHA)"*) ;; *) die "version '$GOT' does not start with '$VERSION ($SHA)'" ;; esac
  fi
fi

step 8 "CELL_ARGS flags (values not printed)"
if [ "$DRY" = 1 ]; then
  log "would: read CELL_ARGS of /etc/kodus/cell/cell.env and releases/*/cell.env; require -gvisor-build-state (and -dev on a dev base)"
else
  ARGS=$(boat_exec "$HOST_ID" sudo sh -c 'for f in /etc/kodus/cell/cell.env /opt/kodus-cell/releases/*/cell.env; do [ -f "$f" ] && { echo "$f"; sed -n "s/^CELL_ARGS=//p" "$f"; }; done') || die "cannot read cell.env"
  printf '%s\n' "$ARGS" | tr -s ' ' '\n' | grep -E '^"?-' | sed 's/^"//; s/=.*/=<hidden>/' | sort -u | sed 's/^/  /' || true
  CUR=$(printf '%s\n' "$ARGS" | awk '/^\/etc\/kodus\/cell\/cell.env$/{getline; print; exit}')
  case "$CUR" in
    *-gvisor-build-state*) ;;
    *)
      if [ "$ALLOW_NO_STATE" = 1 ]; then
        log "WARNING: -gvisor-build-state missing (allowed)"
      else
        die "-gvisor-build-state missing from CELL_ARGS (fix with pilot-base.sh --build-state-only, or pass --allow-no-build-state)"
      fi ;;
  esac
  case "$FROM" in
    *-dev-*) case "$CUR" in *-dev*) ;; *) die "dev base lost -dev in CELL_ARGS" ;; esac ;;
  esac
fi

step 9 "preflight (a sealed host fails hub and egress-container by design)"
if [ "$DRY" = 1 ]; then
  log "would: $HOST_BIN preflight -config /etc/kodus/cell/cell.yaml <CELL_ARGS>"
else
  PF="$HOST_BIN preflight -config /etc/kodus/cell/cell.yaml \$(sed -n 's/^CELL_ARGS=\"\\(.*\\)\"\$/\\1/p' /etc/kodus/cell/cell.env) 2>&1 | tail -25"
  boat_exec "$HOST_ID" sudo sh -c "$PF" || log "WARNING: preflight failed; read the lines above (hub and egress-container fail on a sealed host)"
fi

step 10 "remove stage again, then seal"
run "rm -rf $STAGE" boat_exec "$HOST_ID" sudo rm -rf "$STAGE"
if [ "$DRY" != 1 ]; then
  LEFT=$(boat_exec "$HOST_ID" sh -c "ls -A $STAGE 2>/dev/null | wc -l") || true
  [ "$(printf '%s' "${LEFT:-0}" | tr -d '[:space:]')" = 0 ] || die "$STAGE is not empty"
fi

step 11 "stop host, snapshot $TO"
run "boat stop $HOST_ID" boat_stop "$HOST_ID"
if [ "$DRY" = 1 ]; then
  log "would: boat snapshot $HOST_ID $TO (retry while 409: the stop is still archiving)"
else
  n=0
  until boat_snapshot "$HOST_ID" "$TO"; do
    n=$((n + 1))
    [ "$n" -lt 20 ] || die "snapshot did not succeed after $n tries"
    log "snapshot not accepted yet, retry $n in 15s"
    sleep 15
  done
fi

cat <<NEXT

Done (dry-run=$DRY). Next steps:
  1. check the snapshot is listed: HOME=$BOAT_HOME $BOAT_BIN snapshots   (look for "event":"saved")
  2. use it: scripts/runtime/dev-boat-up.sh --cell-base $TO   (or bump BOAT_CELL_BASE in that script)
  3. the stopped host still holds its disk: HOME=$BOAT_HOME $BOAT_BIN delete --yes $HOST_ID
     (the script never deletes anything)
NEXT
