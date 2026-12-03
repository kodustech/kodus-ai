#!/usr/bin/env bash
# Builds a new dev cell base snapshot on boat from an existing one, with a
# freshly built cell binary, so cell (Go) fixes reach the boat pool.
#
#   build-cell-base.sh --from <base> --to <new-name> [--build | --cell-binary <path>]
#                      [--allow-no-build-state] [--dry-run] [--smoke] [--template-build-runtime runc]
#                      [--workload-runtime runc] [--swap-gb N] [--claim-limits required]
#
# --template-build-runtime runc: adds -gvisor-template-build-runtime runc to CELL_ARGS (every cell.env), so a host of
# this base bound to an environment template builds outside gVisor; every other host keeps gVisor (the cell decides by
# its hub-given bound key). gvisor only. The preflight of step 9 then runs with it.
# --workload-runtime runc: adds -gvisor-workload-runtime runc, so a fleet host of one org (a Run's, a suite's, a
# setup's, a template's or a warm one) runs the compose services and their builds outside gVisor: the boat VM is the
# isolation (proposal-boat-boundaries.md item 3). A host of this base that is not such a fleet host refuses to start.
# --swap-gb N: a boot unit makes and enables an N GiB swapfile before the cell starts (swap-ensure.sh). The cell lets
# each capped compose service swap as much as its memory cap; boat's own 2 GiB swapfile leaves a service at its cap
# OOM-killed while the host has memory free. gvisor only.
#
# --claim-limits required: turns on -gvisor-claim-limits with the cgroupfs backend (off by default). The services of a
# claim then share ONE aggregate cgroup ceiling (the claim's size) instead of the fixed per-service split of memplan.go
# (data store 512 MB, app 4:1 over the rest), so an app can use what the data stores leave. Host side:
# claim-limits-ensure.sh (Docker cgroupfs driver, runsc --oci-seccomp, a delegated /sys/fs/cgroup/kodus-claims, remade
# at boot). Adds -gvisor-claim-limits required, -gvisor-claim-limit-backend cgroupfs and -gvisor-claim-cgroup-root to
# CELL_ARGS of every cell.env; refuses a CELL_ARGS with -gvisor-warm-fork-reset or -memory-admission off (the cell
# refuses both with claim limits). Step 9 then fails the build when a claim-limits-* or memory-admission preflight row
# is not ok. gvisor only. A ready Run claim settles to what it holds plus room and never rises; a suite shard is not
# settled (docs/runtime/knobs.md -gvisor-mem-ready).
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
# --smoke: after the snapshot, runs smoke-cell-base.sh on it (one more throwaway host, about 10 minutes: runsc,
# registry push, BuildKit cache, binary version, stop/resume); a failed stage makes this script exit 1. gvisor only.
#
# Every boat call is one of boat_new, boat_exec, boat_push, boat_stop,
# boat_snapshot below: adjust the CLI syntax there only.
#
# --backend firecracker (docs/runtime/dev-boat.md "Firecracker test pool (M0)"): turns a docker-gvisor dev base into a
# microVM one, named kodus-cell-<release>-fc-vN. After the new cell binary is installed it, on the throwaway host:
# installs the packages, checks /dev/kvm for real, installs the signed microVM kit (--kit-image <ref>@sha256:<hex>,
# cosign-verified here first, or --kit-dir <extracted kit>) and checks its manifest.json against --kit-digest, makes
# an XFS reflink state disk (--state-gb), rewrites CELL_ARGS (drops every flag only docker-gvisor reads, keeps -dev and
# the hub, egress and observer flags, adds -isolation-backend firecracker and the kit and state flags), runs
# `cell preflight` (the microvm row must be ok), runs the read-only checks of kvm-security-suite.sh, unmounts the state
# disk and snapshots. The host side is fc-host.sh (pushed to the host). Flags:
#   --kit-image REF@sha256:HEX | --kit-dir DIR   (one of them, unless --from is already a -fc- base)
#   --kit-digest sha256:HEX      the kit's manifest.json digest, from the release notes (never from the artifact)
#   --state-gb N (60)  --data-gb N (20)  --host-policy dedicated|shared (dedicated)  --skip-cosign
#   --verify                     no --to: create a host from an -fc- base --from, run the checks, stop it, no snapshot
set -euo pipefail

BOAT_BIN=${BOAT_BIN:-boat}
BOAT_HOME=${BOAT_HOME:-$HOME}
NAME_RE='^kodus-cell-[a-z0-9-]+-v[0-9]+$'
MODULE=github.com/kodustech/kodus-ai/apps/runtime-cell
HOST_BIN=/opt/kodus-cell/current/bin/cell
STAGE=/home/user/stage
FROM="" TO="" BIN="" MODE=build DRY=0 ALLOW_NO_STATE=0 SMOKE=0 TEMPLATE_RT="" WORKLOAD_RT="" SWAP_GB="" CLAIM_LIMITS=""
CLAIM_ROOT=/sys/fs/cgroup/kodus-claims
HOST_ID=""
BACKEND=gvisor KIT_IMAGE="" KIT_DIR="" KIT_DIGEST="" STATE_GB=60 DATA_GB=20 HOST_POLICY=dedicated SKIP_COSIGN=0 VERIFY=0
FC_NAME_RE='^kodus-cell-[a-z0-9-]+-fc-v[0-9]+$'
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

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
    --template-build-runtime) TEMPLATE_RT=${2:-}; shift 2 ;;
    --workload-runtime) WORKLOAD_RT=${2:-}; shift 2 ;;
    --swap-gb) SWAP_GB=${2:-}; shift 2 ;;
    --claim-limits) CLAIM_LIMITS=${2:-}; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    --smoke) SMOKE=1; shift ;;
    --host) USE_HOST=$2; shift 2 ;;
    --backend) BACKEND=${2:-}; shift 2 ;;
    --kit-image) KIT_IMAGE=${2:-}; shift 2 ;;
    --kit-dir) KIT_DIR=${2:-}; shift 2 ;;
    --kit-digest) KIT_DIGEST=${2:-}; shift 2 ;;
    --state-gb) STATE_GB=${2:-}; shift 2 ;;
    --data-gb) DATA_GB=${2:-}; shift 2 ;;
    --host-policy) HOST_POLICY=${2:-}; shift 2 ;;
    --skip-cosign) SKIP_COSIGN=1; shift ;;
    --verify) VERIFY=1; shift ;;
    -h|--help) usage ;;
    *) echo "unknown argument: $1" >&2; usage ;;
  esac
done

# ---- boat calls: the only place that knows the CLI syntax -------------------
boat() { HOME="$BOAT_HOME" command "$BOAT_BIN" --no-update "$@"; }   # command: never this function again
boat_new() { boat new --from "$FROM" --type large --no-env --name "build-${TO:-verify}" --json; }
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

# fc <fc-host.sh command...>: the host side of the firecracker backend, as root on the host.
fc() { boat_exec "$HOST_ID" sudo bash "$STAGE/fc-host.sh" "$@"; }
# fc_long <desc> <fc-host.sh command...>: the same, in the background on the host and polled (a boat exec lasts 5 minutes
# at most; a kit download or copy can take longer). Polls every 15 s for up to 40 minutes.
fc_long() {
  local desc=$1 n=0 rc=""
  shift
  if [ "$DRY" = 1 ]; then log "would: $desc (background job, polled)"; return 0; fi
  log "$desc"
  boat_exec "$HOST_ID" sh -c "rm -f $STAGE/job.rc; setsid nohup sh -c 'sudo bash $STAGE/fc-host.sh $* >$STAGE/job.log 2>&1; echo \$? >$STAGE/job.rc' >/dev/null 2>&1 </dev/null &"
  until rc=$(boat_exec "$HOST_ID" sh -c "cat $STAGE/job.rc 2>/dev/null" 2>/dev/null) && [ -n "${rc//[[:space:]]/}" ]; do
    n=$((n + 1))
    [ "$n" -le 160 ] || die "$desc: still running after 40 minutes (log: $STAGE/job.log on the host)"
    sleep 15
  done
  boat_exec "$HOST_ID" sh -c "tail -n 12 $STAGE/job.log" || true
  [ "$(printf '%s' "$rc" | tr -d '[:space:]')" = 0 ] || die "$desc failed (exit $rc)"
}
make_host() {
  if [ -n "${USE_HOST:-}" ]; then
    HOST_ID=$USE_HOST
    log "using the existing host $HOST_ID (made from $FROM)"
  elif [ "$DRY" = 1 ]; then
    log "would: boat new --from $FROM --type large --no-env --json"
    HOST_ID=DRYRUN
  else
    local J
    J=$(boat_new) || die "boat new failed"
    # JSON lines (created, state..., ready): the id of the ready event.
    HOST_ID=$(printf '%s\n' "$J" | jq -r 'select(.event == "ready") | .id // empty' 2>/dev/null | tail -1 || true)
    [ -n "$HOST_ID" ] || die "could not read the host id from boat new output (adjust boat_new or this parse)"
    log "host $HOST_ID"
  fi
}
# fc_host_checks: the read-only part, shared by a build and --verify. Preflight needs the state disk mounted.
fc_host_checks() {
  run "fc-host.sh facts (kvm opens, tun, cgroup v2, cell user, disk)" fc facts || die "host facts failed"
  run "mount the state disk and run the kvm-security-suite.sh read-only checks" fc check || die "host checks failed"
  if [ "$DRY" = 1 ]; then log "would: cell preflight must show driver microvm and an ok microvm row"; else fc preflight || die "preflight failed"; fi
}

# fc_prepare_host: step 8 of a firecracker build.
fc_prepare_host() {
  if [ "$DRY" = 1 ]; then
    log "would: apt packages (nftables iproute2 procps xfsprogs python3) if missing"
  else
    fc packages || die "packages"
  fi
  if [ "$FC_REBUILD" = 1 ]; then
    log "--from is an -fc- base and no kit was given: kit, state disk and CELL_ARGS are kept as they are"
    run "start the state disk" boat_exec "$HOST_ID" sudo systemctl start kodus-fc-state.service
  else
    if [ -n "$KIT_IMAGE" ]; then
      if [ "$SKIP_COSIGN" = 1 ]; then log "WARNING: cosign verification skipped (--skip-cosign); the image is still pinned by digest and the manifest digest is checked"
      elif [ "$DRY" = 1 ]; then log "would: cosign verify $KIT_IMAGE --certificate-identity-regexp https://github.com/kodustech/kodus-ai/ --certificate-oidc-issuer https://token.actions.githubusercontent.com"
      else
        command -v cosign >/dev/null || die "cosign not found here: install it, or pass --skip-cosign and accept the digest pin alone"
        cosign verify "$KIT_IMAGE" --certificate-identity-regexp 'https://github.com/kodustech/kodus-ai/' --certificate-oidc-issuer https://token.actions.githubusercontent.com >/dev/null || die "cosign verify failed for $KIT_IMAGE"
        log "cosign: $KIT_IMAGE is signed by this repository's workflows"
      fi
      fc_long "install the kit from $KIT_IMAGE (docker create + cp on the host), check manifest.json against $KIT_DIGEST" kit image "$KIT_IMAGE" "$KIT_DIGEST"
    else
      if [ "$DRY" = 1 ]; then log "would: check $KIT_DIR/manifest.json sha256 equals $KIT_DIGEST, tar it, push it, extract it on the host"
      else
        local got
        got="sha256:$( { shasum -a 256 "$KIT_DIR/manifest.json" 2>/dev/null || sha256sum "$KIT_DIR/manifest.json"; } | cut -d' ' -f1)"
        [ "$got" = "$KIT_DIGEST" ] || die "$KIT_DIR/manifest.json is $got, not the pinned $KIT_DIGEST"
        local tgz; tgz=$(mktemp -d)/kit.tgz
        tar -C "$KIT_DIR" -czf "$tgz" . || die "tar of the kit failed"
        log "pushing the kit ($(du -h "$tgz" | cut -f1))"
        boat_push "$HOST_ID" "$tgz" "$STAGE/kit.tgz" || die "push of the kit failed"
        rm -f "$tgz"
      fi
      fc_long "extract the kit on the host, check manifest.json against $KIT_DIGEST" kit tar "$STAGE/kit.tgz" "$KIT_DIGEST"
    fi
    run "XFS reflink state disk of $STATE_GB GiB, mounted before kodus-cell.service" fc state "$STATE_GB"
    if [ "$DRY" = 1 ]; then log "would: rewrite CELL_ARGS of every cell.env and cell.yaml (data disk $DATA_GB GiB, host policy $HOST_POLICY)"
    else
      local out
      out=$(fc args "$DATA_GB" "$HOST_POLICY" "$KIT_DIGEST") || die "CELL_ARGS rewrite failed"
      printf '%s\n' "$out"
      local now; now=$(printf '%s\n' "$out" | sed -n 's|^/etc/kodus/cell/cell.env: flags now ||p')
      case " $now " in *" -isolation-backend "*) ;; *) die "CELL_ARGS has no -isolation-backend after the rewrite" ;; esac
      case " $now " in *" -gvisor-"*) die "a -gvisor- flag is still in CELL_ARGS: $now" ;; esac
      case "$FROM" in *-dev-*) case " $now " in *" -dev "*) ;; *) die "dev base lost -dev in CELL_ARGS" ;; esac ;; esac
    fi
  fi
  fc_host_checks
}

step 1 "validate"
case "$BACKEND" in gvisor|firecracker) ;; *) die "--backend: gvisor or firecracker" ;; esac
[[ "$FROM" =~ $NAME_RE ]] || die "--from must match $NAME_RE"
FC=0
FC_REBUILD=0
if [ "$BACKEND" = firecracker ]; then
  FC=1
  [ -f "$HERE/fc-host.sh" ] || die "fc-host.sh is not next to this script"
  [ "$VERIFY" = 1 ] || [[ "$TO" =~ $FC_NAME_RE ]] || die "--to for --backend firecracker must match $FC_NAME_RE (kodus-cell-dev-<sha9>-fc-vN)"
  [[ "$STATE_GB" =~ ^[0-9]+$ && "$STATE_GB" -ge 20 ]] || die "--state-gb: a number of at least 20"
  [[ "$DATA_GB" =~ ^[0-9]+$ && "$DATA_GB" -ge 1 && "$DATA_GB" -lt "$STATE_GB" ]] || die "--data-gb: a number below --state-gb"
  case "$HOST_POLICY" in dedicated|shared) ;; *) die "--host-policy: dedicated or shared" ;; esac
  if [[ "$FROM" == *-fc-* ]]; then
    if [ -z "$KIT_IMAGE$KIT_DIR" ]; then FC_REBUILD=1; fi
  else
    [ "$VERIFY" = 0 ] || die "--verify needs --from to be an -fc- base"
  fi
  if [ "$FC_REBUILD" = 0 ] && [ "$VERIFY" = 0 ]; then
    [ -n "$KIT_IMAGE" ] || [ -n "$KIT_DIR" ] || die "give --kit-image <ref>@sha256:<hex> or --kit-dir <dir> (the kit is not in a gvisor base)"
    [ -z "$KIT_IMAGE" ] || [ -z "$KIT_DIR" ] || die "--kit-image or --kit-dir, not both"
    [[ "$KIT_DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]] || die "--kit-digest sha256:<hex of the kit manifest.json> is required (from the release notes of the kit build)"
    [ -z "$KIT_IMAGE" ] || [[ "$KIT_IMAGE" =~ ^[a-z0-9./_-]+(:[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$ ]] || die "--kit-image must be pinned by digest: <ref>@sha256:<hex>"
    [ -z "$KIT_DIR" ] || [ "$DRY" = 1 ] || [ -s "$KIT_DIR/manifest.json" ] || die "no $KIT_DIR/manifest.json"
  fi
  # The flags the cell refuses on the microvm driver are listed in fc-host.sh; the source of truth is flagOwners.
  OWNERS=$(git -C "$HERE" rev-parse --show-toplevel 2>/dev/null || true)
  if [ -n "$OWNERS" ] && [ -f "$OWNERS/apps/runtime-cell/cmd/cell/drivers.go" ]; then
    SRC=$(grep -E '\{Name: "[a-z0-9-]+", Drivers: \[\]string\{[^}]*dockergvisor\.Kind' "$OWNERS/apps/runtime-cell/cmd/cell/drivers.go" | grep -v 'microvm\.Kind' | sed -E 's/.*Name: "([^"]+)".*/\1/' | grep -v '^gvisor-$' | sort | tr '\n' ' ')
    MINE=$(sed -n 's/^GVISOR_ONLY="\(.*\)"$/\1/p' "$HERE/fc-host.sh" | tr ' ' '\n' | sort | tr '\n' ' ')
    [ "$SRC" = "$MINE" ] || die "fc-host.sh GVISOR_ONLY drifted from flagOwners in cmd/cell/drivers.go: source says [$SRC], script has [$MINE]"
  fi
else
  [[ "$FROM" != *-fc-* ]] || die "--from is a firecracker base: pass --backend firecracker"
  [ "$VERIFY" = 0 ] || die "--verify is for --backend firecracker"
fi
if [ -n "$CLAIM_LIMITS" ]; then
  [ "$CLAIM_LIMITS" = required ] || die "--claim-limits takes required"
  [ "$BACKEND" = gvisor ] || die "--claim-limits is for a gvisor base"
fi
if [ "$VERIFY" = 0 ]; then
  [[ "$TO" =~ $NAME_RE ]] || die "--to must match $NAME_RE"
  [ "$FROM" != "$TO" ] || die "--from and --to are the same"
fi
if [ "$MODE" = binary ] && [ "$VERIFY" = 0 ]; then
  [ -n "$BIN" ] || die "--cell-binary needs a path"
  [ "$DRY" = 1 ] || [ -s "$BIN" ] || die "no such binary: $BIN"
fi
[ "$DRY" = 1 ] || command -v "$BOAT_BIN" >/dev/null || die "$BOAT_BIN not found"
[ "$DRY" = 1 ] || command -v jq >/dev/null || die "jq not found"
log "from=$FROM to=${TO:-<none: verify>} backend=$BACKEND mode=$MODE boat-home=$BOAT_HOME dry-run=$DRY verify=$VERIFY"

if [ "$VERIFY" = 1 ]; then
  step 2 "verify an -fc- base: host from $FROM, checks, no snapshot"
  make_host
  run "rm -rf $STAGE" boat_exec "$HOST_ID" sudo rm -rf "$STAGE"
  run "mkdir $STAGE" boat_exec "$HOST_ID" mkdir -p "$STAGE"
  run "push fc-host.sh" boat_push "$HOST_ID" "$HERE/fc-host.sh" "$STAGE/fc-host.sh"
  run "start the state disk" boat_exec "$HOST_ID" sudo systemctl start kodus-fc-state.service
  fc_host_checks
  run "show the kit digest the cell pins and the files the host has" boat_exec "$HOST_ID" sudo sh -c "sha256sum /var/tmp/kodus-fc/kit/manifest.json; ls /var/tmp/kodus-fc"
  run "stop the state disk" fc unmount
  run "rm -rf $STAGE" boat_exec "$HOST_ID" sudo rm -rf "$STAGE"
  run "boat stop $HOST_ID" boat_stop "$HOST_ID"
  echo "verified (dry-run=$DRY). Delete the stopped host: HOME=$BOAT_HOME $BOAT_BIN delete --yes $HOST_ID"
  exit 0
fi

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
make_host

step 4 "remove stale stage"
run "rm -rf $STAGE" boat_exec "$HOST_ID" sudo rm -rf "$STAGE"

step 5 "push binary to stage"
run "mkdir $STAGE" boat_exec "$HOST_ID" mkdir -p "$STAGE"
run "push ${BIN:-the built binary} -> $STAGE/cell" boat_push "$HOST_ID" "$BIN" "$STAGE/cell"
[ "$FC" = 0 ] || run "push fc-host.sh -> $STAGE/fc-host.sh" boat_push "$HOST_ID" "$HERE/fc-host.sh" "$STAGE/fc-host.sh"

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
if [ "$FC" = 1 ]; then
  fc_prepare_host
elif [ "$DRY" = 1 ]; then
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
if [ -n "$TEMPLATE_RT" ]; then
  [ "$TEMPLATE_RT" = runc ] || die "--template-build-runtime takes runc"
  [ "$FC" = 0 ] || die "--template-build-runtime is for a gvisor base"
  if [ "$DRY" = 1 ]; then
    log "would: add -gvisor-template-build-runtime runc to CELL_ARGS of every cell.env"
  else
    run "add -gvisor-template-build-runtime runc to CELL_ARGS of every cell.env" boat_exec "$HOST_ID" sudo sh -c \
      'for f in /etc/kodus/cell/cell.env /opt/kodus-cell/releases/*/cell.env; do [ -f "$f" ] || continue; grep -q -- "-gvisor-template-build-runtime" "$f" || sed -i "s/^CELL_ARGS=\"\(.*\)\"\$/CELL_ARGS=\"\1 -gvisor-template-build-runtime runc\"/" "$f"; grep -q -- "-gvisor-template-build-runtime runc" "$f" || exit 1; done' \
      || die "could not add -gvisor-template-build-runtime to CELL_ARGS"
  fi
fi
if [ -n "$WORKLOAD_RT" ]; then
  [ "$WORKLOAD_RT" = runc ] || die "--workload-runtime takes runc"
  [ "$FC" = 0 ] || die "--workload-runtime is for a gvisor base"
  if [ "$DRY" = 1 ]; then
    log "would: add -gvisor-workload-runtime runc to CELL_ARGS of every cell.env"
  else
    run "add -gvisor-workload-runtime runc to CELL_ARGS of every cell.env" boat_exec "$HOST_ID" sudo sh -c \
      'for f in /etc/kodus/cell/cell.env /opt/kodus-cell/releases/*/cell.env; do [ -f "$f" ] || continue; grep -q -- "-gvisor-workload-runtime" "$f" || sed -i "s/^CELL_ARGS=\"\(.*\)\"\$/CELL_ARGS=\"\1 -gvisor-workload-runtime runc\"/" "$f"; grep -q -- "-gvisor-workload-runtime runc" "$f" || exit 1; done' \
      || die "could not add -gvisor-workload-runtime to CELL_ARGS"
  fi
fi

if [ -n "$CLAIM_LIMITS" ]; then
  step "8a" "claim limits: refuse flags the cell refuses with them, then add the flags"
  if [ "$DRY" = 1 ]; then
    log "would: refuse -gvisor-warm-fork-reset and -memory-admission off in CELL_ARGS; add -gvisor-claim-limits required -gvisor-claim-limit-backend cgroupfs -gvisor-claim-cgroup-root $CLAIM_ROOT to CELL_ARGS of every cell.env"
  else
    run "refuse a CELL_ARGS the cell would refuse with claim limits" boat_exec "$HOST_ID" sudo sh -c \
      'for f in /etc/kodus/cell/cell.env /opt/kodus-cell/releases/*/cell.env; do [ -f "$f" ] || continue; if sed -n "s/^CELL_ARGS=//p" "$f" | grep -Eq -- "-gvisor-warm-fork-reset([ =]true| |\"|$)|-memory-admission(=| )false"; then echo "$f: -gvisor-warm-fork-reset or -memory-admission=false: the cell refuses either with claim limits" >&2; exit 1; fi; done' \
      || die "CELL_ARGS has a flag that claim limits refuse (see above): remove it from the base first"
    run "add claim limits flags to CELL_ARGS of every cell.env" boat_exec "$HOST_ID" sudo sh -c \
      'for f in /etc/kodus/cell/cell.env /opt/kodus-cell/releases/*/cell.env; do [ -f "$f" ] || continue; grep -q -- "-gvisor-claim-limits" "$f" || sed -i "s|^CELL_ARGS=\"\(.*\)\"\$|CELL_ARGS=\"\1 -gvisor-claim-limits required -gvisor-claim-limit-backend cgroupfs -gvisor-claim-cgroup-root '"$CLAIM_ROOT"'\"|" "$f"; grep -q -- "-gvisor-claim-limits required" "$f" || exit 1; done' \
      || die "could not add the claim limits flags to CELL_ARGS"
  fi
  [ -f "$HERE/claim-limits-ensure.sh" ] || die "claim-limits-ensure.sh is not next to this script"
  run "push claim-limits-ensure.sh -> $STAGE/" boat_push "$HOST_ID" "$HERE/claim-limits-ensure.sh" "$STAGE/claim-limits-ensure.sh"
  run "install kodus-claim-limits.service (Docker cgroupfs driver, runsc --oci-seccomp, $CLAIM_ROOT) and check it" boat_exec "$HOST_ID" sudo bash "$STAGE/claim-limits-ensure.sh" install \
    || die "the host is not ready for claim limits (see the lines above)"
fi

if [ "$FC" = 0 ]; then
  # boat restores the snapshot's files after dockerd started, so a snapshot's daemon.json is not read at boot
  # (docker-runtimes-ensure.sh): a boot unit reloads Docker; the build fails unless docker info lists runsc now.
  step "8b" "runsc in the running dockerd, and a boot unit that keeps it so"
  [ -f "$HERE/docker-runtimes-ensure.sh" ] || die "docker-runtimes-ensure.sh is not next to this script"
  run "push docker-runtimes-ensure.sh -> $STAGE/" boat_push "$HOST_ID" "$HERE/docker-runtimes-ensure.sh" "$STAGE/docker-runtimes-ensure.sh"
  run "install kodus-docker-runtimes.service and require docker info to list runsc" boat_exec "$HOST_ID" sudo bash "$STAGE/docker-runtimes-ensure.sh" install \
    || die "runsc is not registered in the running dockerd (see the lines above)"
fi

if [ -n "$SWAP_GB" ]; then
  [ "$FC" = 0 ] || die "--swap-gb is for a gvisor base"
  step "8c" "a ${SWAP_GB} GiB swapfile at boot (swap-ensure.sh)"
  [ -f "$HERE/swap-ensure.sh" ] || die "swap-ensure.sh is not next to this script"
  run "push swap-ensure.sh -> $STAGE/" boat_push "$HOST_ID" "$HERE/swap-ensure.sh" "$STAGE/swap-ensure.sh"
  run "install kodus-swap.service and require the swapfile active" boat_exec "$HOST_ID" sudo bash "$STAGE/swap-ensure.sh" install "$SWAP_GB" \
    || die "the swapfile is not active (see the lines above)"
  # The file is made again at boot: keep it out of the snapshot.
  run "swapoff and remove the swapfile before the snapshot" boat_exec "$HOST_ID" sudo sh -c 'swapoff /var/lib/kodus-swap/swapfile && rm -f /var/lib/kodus-swap/swapfile'
fi

# A unit the cell requires that fails its first start at boot leaves the cell never started: systemd fails its start job with
# result 'dependency' and the cell's Restart= does not cover that (cell-start-retry.sh). A timer starts it again, bounded.
step "8d" "start the cell again after a dependency failed at boot (cell-start-retry.sh)"
[ -f "$HERE/cell-start-retry.sh" ] || die "cell-start-retry.sh is not next to this script"
run "push cell-start-retry.sh -> $STAGE/" boat_push "$HOST_ID" "$HERE/cell-start-retry.sh" "$STAGE/cell-start-retry.sh"
run "install kodus-cell-start-retry.timer" boat_exec "$HOST_ID" sudo bash "$STAGE/cell-start-retry.sh" install \
  || die "kodus-cell-start-retry.timer is not enabled (see the lines above)"

step 9 "preflight (a sealed host fails hub and egress-container by design)"
if [ "$FC" = 1 ]; then
  log "done in step 8 (the microvm row must be ok; hub, cell-cert and egress rows fail on a sealed host)"
elif [ "$DRY" = 1 ]; then
  log "would: $HOST_BIN preflight -config /etc/kodus/cell/cell.yaml <CELL_ARGS>"
else
  PF="$HOST_BIN preflight -config /etc/kodus/cell/cell.yaml \$(sed -n 's/^CELL_ARGS=\"\\(.*\\)\"\$/\\1/p' /etc/kodus/cell/cell.env) 2>&1 | tail -25"
  PF_OUT=$(boat_exec "$HOST_ID" sudo sh -c "$PF") && PF_RC=0 || PF_RC=$?
  printf '%s\n' "$PF_OUT"
  [ "$PF_RC" = 0 ] || log "WARNING: preflight failed; read the lines above (hub and egress-container fail on a sealed host)"
  if [ -n "$CLAIM_LIMITS" ]; then
    # The cell's own refusal is the gate: the tail above may cut rows, so ask for the claim limits rows again.
    ROWS=$(boat_exec "$HOST_ID" sudo sh -c "${PF%| tail -25} | grep -E '^(ok|warn|fail) +(claim-limits-|memory-admission|settings)'") || true
    printf '%s\n' "$ROWS"
    printf '%s\n' "$ROWS" | grep -Eq '^ok +claim-limits-socket' && printf '%s\n' "$ROWS" | grep -Eq '^ok +claim-limits-cgroup' && printf '%s\n' "$ROWS" | grep -Eq '^ok +claim-limits-root' \
      || die "the cell's preflight does not pass the claim-limits-socket, claim-limits-cgroup and claim-limits-root rows (see above)"
    ! printf '%s\n' "$ROWS" | grep -Eq '^fail ' || die "the cell's preflight fails a settings or memory-admission row with claim limits on (see above)"
  fi
fi

step 10 "remove stage again, then seal"
if [ "$FC" = 1 ]; then run "unmount the state disk (the image is consistent in the snapshot)" fc unmount; fi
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

SMOKE_RC=0
if [ "$SMOKE" = 1 ]; then
  step 12 "smoke the new base $TO"
  if [ "$FC" = 1 ]; then log "--smoke is for gvisor bases: use --backend firecracker --verify for an -fc- base"
  elif [ "$DRY" = 1 ]; then log "would: $HERE/smoke-cell-base.sh $TO${MODE:+ --expect-version $VERSION} (one more throwaway host, stopped at the end)"
  else
    BOAT_HOME=$BOAT_HOME BOAT_BIN=$BOAT_BIN "$HERE/smoke-cell-base.sh" "$TO" $([ "$MODE" = build ] && echo "--expect-version $VERSION") || SMOKE_RC=$?
    [ "$SMOKE_RC" = 0 ] || echo "SMOKE FAILED (exit $SMOKE_RC): the snapshot $TO exists but a stage above failed; do not use it as a base" >&2
  fi
fi

cat <<NEXT

Done (dry-run=$DRY). Next steps:
  1. check the snapshot is listed: HOME=$BOAT_HOME $BOAT_BIN snapshots   (look for "event":"saved")
  2. use it: $( [ "$FC" = 1 ] && echo "scripts/runtime/dev-boat-fc-pool.sh --cell-base $TO --org <uuid>   (a separate pool; docs/runtime/dev-boat.md \"Firecracker test pool (M0)\")" || echo "scripts/runtime/dev-boat-up.sh --cell-base $TO   (or bump BOAT_CELL_BASE in that script)" )
  3. the stopped host still holds its disk: HOME=$BOAT_HOME $BOAT_BIN delete --yes $HOST_ID
     (the script never deletes anything)
NEXT
[ "$SMOKE_RC" = 0 ]
