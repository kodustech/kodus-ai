#!/usr/bin/env bash
# Stage-by-stage smoke of a saved dev cell base on boat, so a broken stage shows in about 10 minutes instead of on a
# 40-minute live Run. It creates ONE throwaway large host from the snapshot and runs the work the cell really does:
#
#   smoke-cell-base.sh <snapshot> [--expect-version <stamp>] [--host <id>] [--ttl <secs>] [--only 1,2,..]
#
#   1 docker info lists runsc (a reload of docker is tried; needing it is a FAIL: the base is not self-sufficient)
#   2 a runsc container reaches another runsc container by IP on a user network
#   3 the cell's registry (pinned image, the flags of dockercli.RunRegistry) under runsc takes a 1.5 GB blob from a
#     runsc client and is not OOMKilled
#   4 BuildKit under runsc, with the cell's exact --export-cache/--import-cache strings, twice: the second shows
#     CACHED steps and the registry holds the cache manifest
#   5 /opt/kodus-cell/current/bin/cell -version starts with --expect-version
#   6 boat stop + resume: uptime is reported (measured 2026-12-02: boat resume does NOT reboot, uptime continues; pass
#     --require-reboot to fail on that), Docker images survive, kodus-cell-enroll.service is "activating" (waiting for
#     /tmp/kodus-enroll.json) on a host with no identity
#
# Each stage prints PASS/FAIL, its seconds and one evidence line. A failed stage does not stop the next ones; the exit
# code is 1 if any failed. The host is STOPPED at the end (never deleted); --host reuses a host you made (and leaves it
# running). Env: BOAT_HOME (HOME of the boat CLI, default /tmp/kb), BOAT_BIN (default boat). No key or token is printed.
#
# Known gap: the cell's own builder image (ghcr.io/kodustech/kodus-runtime-builder) is tried first; when it cannot be
# pulled (private), stage 4 uses upstream rootless BuildKit at the version builder-image/Dockerfile patches (the
# cache/push logic is the same, the two patches are not exercised).
set -uo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$HERE/../../.." && pwd)
CELL_SRC=$ROOT/apps/runtime-cell
NAME_RE='^kodus-cell-[a-z0-9-]+-v[0-9]+$'
HOST_BIN=/opt/kodus-cell/current/bin/cell
SNAP="" EXPECT="" USE_HOST="" TTL=3600 ONLY="" REQUIRE_REBOOT=0

usage() { sed -n '2,5p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }
while [ $# -gt 0 ]; do
  case "$1" in
    --expect-version) EXPECT=${2:-}; shift 2 ;;
    --host) USE_HOST=${2:-}; shift 2 ;;
    --ttl) TTL=${2:-}; shift 2 ;;
    --only) ONLY=${2:-}; shift 2 ;;
    --require-reboot) REQUIRE_REBOOT=1; shift ;;
    -h|--help) usage ;;
    -*) echo "unknown argument: $1" >&2; usage ;;
    *) [ -z "$SNAP" ] || usage; SNAP=$1; shift ;;
  esac
done
log() { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*"; }
die() { echo "error: $*" >&2; exit 2; }
[ -n "$SNAP" ] && [[ "$SNAP" =~ $NAME_RE ]] || die "give a saved base name matching $NAME_RE"
[[ "$TTL" =~ ^[0-9]+$ ]] || die "--ttl: seconds"
command -v jq >/dev/null || die "jq not found"
command -v "${BOAT_BIN:-boat}" >/dev/null || die "${BOAT_BIN:-boat} not found"

B() { HOME=${BOAT_HOME:-/tmp/kb} command "${BOAT_BIN:-boat}" --no-update "$@"; }

# ---- what the cell does, read from its source so the smoke cannot drift --------------------------------------------
# Missing source (the script copied elsewhere) is an error: a smoke with guessed strings proves nothing.
REG_IMAGE=$(sed -n 's/^const defaultRegistryImage = "\(.*\)"$/\1/p' "$CELL_SRC/cmd/cell/config.go" 2>/dev/null)
REG_MEM=$(sed -n 's/^const DefaultRegistryMemory = "\(.*\)"$/\1/p' "$CELL_SRC/internal/dockercli/registry.go" 2>/dev/null)
EXPORT_TAIL=$(sed -n 's/.*registryCacheSpec(b\.RemoteCacheTo, b\.RemoteCacheInsecure, "\([^"]*\)").*/\1/p' "$CELL_SRC/internal/dockercli/dockercli.go" 2>/dev/null)
BK_VERSION=$(sed -n 's/^ARG BUILDKIT_VERSION=\(v[0-9.]*\)$/\1/p' "$CELL_SRC/builder-image/Dockerfile" 2>/dev/null)
BUILDER_IMAGE=$(sed -n 's/^const defaultBuilderImage = "\(.*\)"$/\1/p' "$CELL_SRC/cmd/cell/config.go" 2>/dev/null)
[ -n "$REG_IMAGE" ] && [ -n "$REG_MEM" ] && [ -n "$EXPORT_TAIL" ] && [ -n "$BK_VERSION" ] && [ -n "$BUILDER_IMAGE" ] \
  || die "cannot read the cell's registry image, memory, export-cache tail or builder from $CELL_SRC (run the script from the repo)"
# The flags below mirror RunRegistry/RunBuild/registryCacheSpec; fail loudly if the source moved on.
for lit in '"--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--read-only", "--tmpfs", "/tmp:size=64m"' '"--pids-limit", "256"'; do
  grep -qF -- "$lit" "$CELL_SRC/internal/dockercli/registry.go" || die "registry.go no longer has [$lit]: update this script's registry flags"
done
for lit in '"type=registry,ref=" + ref + rest' '",registry.insecure=true"' '"seccomp=unconfined"' '"--export-cache"' '"--import-cache"' '"--oci-worker-no-process-sandbox"'; do
  grep -qF -- "${lit//\"/}" <(tr -d '"' <"$CELL_SRC/internal/dockercli/dockercli.go") || die "dockercli.go no longer has [$lit]: update this script's build flags"
done

# ---- host ----------------------------------------------------------------------------------------------------------
HOST_ID="" CREATED=0 STOPPED=0 FAILS=0
stop_host() {
  [ "$CREATED" = 1 ] && [ "$STOPPED" = 0 ] && [ -n "$HOST_ID" ] || return 0
  log "stopping $HOST_ID (never deleted)"
  B stop "$HOST_ID" >/dev/null 2>&1 && STOPPED=1 || echo "could not stop $HOST_ID: HOME=${BOAT_HOME:-/tmp/kb} ${BOAT_BIN:-boat} stop $HOST_ID" >&2
}
trap stop_host EXIT
trap 'echo "interrupted" >&2; exit 130' INT TERM

# H <timeout-secs> cmd...: stdout of the command on the host; exit code of the command (125 if boat itself failed).
H() {
  local t=$1 out
  shift
  out=$(B exec --json --timeout "$t" "$HOST_ID" -- "$@" 2>/dev/null)
  printf '%s' "$out" | jq -e .exitCode >/dev/null 2>&1 || return 125   # boat answered no result (a non-zero command exit still answers one)
  printf '%s' "$out" | jq -r '.stdout // ""'
  return "$(printf '%s' "$out" | jq -r '.exitCode // 125')"
}
# wait_exec: a host answers exec (after new or resume), bounded.
wait_exec() {
  local n=0
  until [ "$(H 20 echo up 2>/dev/null)" = up ]; do
    n=$((n + 1)); [ "$n" -le "${1:-60}" ] || return 1; sleep 5
  done
}

if [ -n "$USE_HOST" ]; then
  HOST_ID=$USE_HOST
  log "using the existing host $HOST_ID (left running)"
else
  log "creating one large host from $SNAP"
  J=$(B new --json --type large --from "$SNAP" --no-env --ttl "$TTL" --name "smoke-${SNAP#kodus-cell-}" 2>&1) || { echo "$J" | cut -c1-300 >&2; die "boat new failed"; }
  HOST_ID=$(printf '%s\n' "$J" | jq -r 'select(.event == "ready") | .id // empty' 2>/dev/null | tail -1)
  [ -n "$HOST_ID" ] || die "no ready event with an id in the boat new output"
  CREATED=1
  log "host $HOST_ID"
fi
wait_exec 60 || die "host $HOST_ID does not answer exec"

# ---- host side script ----------------------------------------------------------------------------------------------
LOCAL=$(mktemp -d)
cat >"$LOCAL/smoke.env" <<ENV
REG_IMAGE=$(printf %q "$REG_IMAGE")
REG_MEM=$(printf %q "$REG_MEM")
EXPORT_TAIL=$(printf %q "$EXPORT_TAIL")
BK_VERSION=$(printf %q "$BK_VERSION")
BUILDER_IMAGE=$(printf %q "$BUILDER_IMAGE")
ENV
cat >"$LOCAL/smoke-host.sh" <<'HOSTSH'
#!/usr/bin/env bash
# Runs as root on the host: smoke-host.sh <stage>. The last line it prints starting EVIDENCE: is the stage's evidence.
set -uo pipefail
. /var/tmp/smoke/smoke.env
S=/var/tmp/smoke
NET=smoke-net SUBNET=10.231.0.0/24
ev() { echo "EVIDENCE: $*"; }
bad() { echo "EVIDENCE: $*"; exit 1; }
clean() { docker rm -f smoke-srv smoke-reg smoke-regb >/dev/null 2>&1; docker network rm $NET >/dev/null 2>&1; true; }
mknet() { docker network rm $NET >/dev/null 2>&1; docker network create --subnet $SUBNET $NET >/dev/null || bad "cannot create the user network"; }
# The cell's registry (dockercli.RunRegistry): same flags, one user network at a fixed IP, storage a host directory.
reg() { # name ip dir
  mkdir -p "$3" && chown 1000:1000 "$3"
  docker run -d --name "$1" --runtime runsc --network $NET --ip "$2" --user 1000:1000 --cap-drop ALL \
    --security-opt no-new-privileges --read-only --tmpfs /tmp:size=64m --pids-limit 256 --memory "$REG_MEM" \
    -e REGISTRY_STORAGE_DELETE_ENABLED=false -e REGISTRY_HTTP_ADDR=0.0.0.0:5000 -e REGISTRY_LOG_LEVEL=warn -e OTEL_TRACES_EXPORTER=none \
    -v "$3:/var/lib/registry" "$REG_IMAGE" >/dev/null
}
cli() { docker run --rm --runtime runsc --network $NET --entrypoint sh "$@"; } # cli <image> -c 'cmd'
http() { # ip path -> status code, from a runsc client
  cli "$REG_IMAGE" -c "wget -q -O /dev/null -S http://$1:5000$2 2>&1 | sed -n 's/^ *HTTP\/[0-9.]* \([0-9]*\).*/\1/p' | head -1" 2>/dev/null
}
waitreg() { local n=0 c; until c=$(http "$1" /v2/) && [ "$c" = 200 ]; do n=$((n + 1)); [ $n -le 20 ] || return 1; sleep 2; done; }

case "$1" in
1)
  has() { docker info --format '{{range $k,$v := .Runtimes}}{{$k}} {{end}}' 2>&1; }
  r=$(has)
  case " $r" in *" runsc "*) ev "docker info runtimes: $r(runsc registered at boot)"; exit 0 ;; esac
  systemctl reload docker; sleep 3
  r2=$(has)
  case " $r2" in
    *" runsc "*) bad "runsc was NOT registered ($r) and only appeared after systemctl reload docker: the base needs the reload (fix the boot order or reload in the enroll/start path)" ;;
    *) bad "runsc not registered even after systemctl reload docker: $r2" ;;
  esac ;;
2)
  clean; mknet
  docker run -d --name smoke-srv --runtime runsc --network $NET --ip 10.231.0.5 --entrypoint sh "$REG_IMAGE" -c 'while true; do echo pong | nc -l -p 8080; done' >/dev/null || bad "server container did not start under runsc"
  n=0; got=""
  until [ "$got" = pong ]; do
    got=$(cli "$REG_IMAGE" -c 'nc -w 5 10.231.0.5 8080' 2>&1 | tail -1)
    n=$((n + 1)); [ "$got" = pong ] || { [ $n -le 5 ] || bad "runsc client got [$got] from 10.231.0.5:8080"; sleep 2; }
  done
  rt=$(docker inspect smoke-srv --format '{{.HostConfig.Runtime}}')
  clean; ev "client reached the server at 10.231.0.5:8080 by IP and read '$got' (server runtime=$rt)" ;;
3)
  clean; mknet; rm -rf $S/reg3
  reg smoke-reg 10.231.0.10 $S/reg3 || bad "registry did not start under runsc"
  waitreg 10.231.0.10 || bad "registry /v2/ never answered 200: $(docker logs --tail 5 smoke-reg 2>&1 | tr '\n' ' ')"
  [ -s $S/blob ] || head -c 1610612736 /dev/urandom >$S/blob
  d=sha256:$(sha256sum $S/blob | cut -d' ' -f1)
  t0=$(date +%s)
  code=$(docker run --rm --runtime runsc --network $NET -v $S/blob:/blob:ro --entrypoint sh curlimages/curl:8.11.1 -c \
    "loc=\$(curl -sS -i -X POST http://10.231.0.10:5000/v2/smoke/blobs/uploads/ | tr -d '\\r' | sed -n 's/^[Ll]ocation: //p'); case \$loc in http*) ;; *) loc=http://10.231.0.10:5000\$loc ;; esac; \
     curl -sS -m 900 -o /dev/null -w '%{http_code}' -X PUT -T /blob -H 'Content-Type: application/octet-stream' \"\$loc&digest=$d\"" 2>&1 | tail -1)
  secs=$(( $(date +%s) - t0 ))
  st=$(docker inspect smoke-reg --format 'oom={{.State.OOMKilled}} running={{.State.Running}} exit={{.State.ExitCode}} restarts={{.RestartCount}}')
  head=$(http 10.231.0.10 /v2/smoke/blobs/$d 2>/dev/null)
  stored=$(du -sm $S/reg3 | cut -f1)
  cleanup_note=$(docker logs --tail 3 smoke-reg 2>&1 | tr '\n' ' ' | cut -c1-200)
  clean
  case "$st" in *"oom=false running=true"*) ;; *) bad "registry did not survive: $st; push http=$code after ${secs}s; log: $cleanup_note" ;; esac
  [ "$code" = 201 ] || bad "1.5 GB blob push answered [$code] after ${secs}s ($st); log: $cleanup_note"
  ev "1.5 GB blob pushed (http 201) in ${secs}s from a runsc client, ${stored} MB on disk, registry $st" ;;
4)
  clean; mknet; rm -rf $S/reg4 $S/out $S/ctx; mkdir -p $S/out $S/ctx
  reg smoke-regb 10.231.0.11 $S/reg4 || bad "registry did not start under runsc"
  waitreg 10.231.0.11 || bad "registry /v2/ never answered 200"
  img=$BUILDER_IMAGE
  docker pull -q "$img" >/dev/null 2>&1 || img=docker.io/moby/buildkit:$BK_VERSION-rootless
  docker image inspect "$img" >/dev/null 2>&1 || docker pull -q "$img" >/dev/null 2>&1 || bad "cannot pull a BuildKit image ($img)"
  cat >$S/ctx/Dockerfile <<'DF'
FROM docker.io/library/alpine:3.21
RUN echo one > /one
RUN head -c 20000000 /dev/urandom > /big
COPY note /note
RUN cat /one /note > /both
DF
  echo note >$S/ctx/note
  printf 'nameserver 8.8.8.8\n' >$S/resolv.conf
  printf '\n[registry."10.231.0.11:5000"]\n  http = true\n' >$S/out/buildkitd.toml
  chown -R 1000:1000 $S/out $S/ctx
  ref=10.231.0.11:5000/smoke/cache:buildcache
  build() { # n
    docker run --rm --name smoke-build --runtime runsc --network $NET --ip 10.231.0.20 --pids-limit 4096 \
      -e "BUILDKITD_FLAGS=--oci-worker-no-process-sandbox --config /out/buildkitd.toml" \
      -v $S/resolv.conf:/etc/resolv.conf:ro -v $S/ctx:/ctx:ro -v $S/out:/out --security-opt seccomp=unconfined \
      --cap-drop NET_RAW --cap-drop AUDIT_WRITE --memory 4g \
      --entrypoint buildctl-daemonless.sh "$img" build --progress plain --frontend dockerfile.v0 \
      --local context=/ctx --local dockerfile=/ctx --opt filename=Dockerfile \
      --import-cache "type=registry,ref=$ref,registry.insecure=true" \
      --export-cache "type=registry,ref=$ref$EXPORT_TAIL,registry.insecure=true" \
      --metadata-file /out/metadata.json \
      --output "type=image,name=10.231.0.11:5000/smoke/app:t$1,push=true,registry.insecure=true,oci-mediatypes=true,compression=uncompressed" \
      >$S/build$1.log 2>&1
  }
  t0=$(date +%s); build 1; rc1=$?; s1=$(( $(date +%s) - t0 ))
  [ $rc1 = 0 ] || bad "first build failed (rc=$rc1, ${s1}s, image $img): $(grep -iE 'error|denied|refused|failed' $S/build1.log | tail -3 | tr '\n' '|' | cut -c1-300)"
  tags=$(http 10.231.0.11 /v2/smoke/cache/tags/list 2>/dev/null)
  t0=$(date +%s); build 2; rc2=$?; s2=$(( $(date +%s) - t0 ))
  [ $rc2 = 0 ] || bad "second build failed (rc=$rc2): $(grep -iE 'error|denied|refused|failed' $S/build2.log | tail -3 | tr '\n' '|' | cut -c1-300)"
  cached=$(grep -c ' CACHED' $S/build2.log)
  cache_tags=$(cli "$REG_IMAGE" -c 'wget -q -O - http://10.231.0.11:5000/v2/smoke/cache/tags/list' 2>&1 | tr -d '\n' | cut -c1-120)
  st=$(docker inspect smoke-regb --format 'oom={{.State.OOMKilled}} running={{.State.Running}}')
  clean
  case "$cache_tags" in *buildcache*) ;; *) bad "registry holds no cache manifest after the build: $cache_tags (export-cache never landed; first build ${s1}s, cacheexport lines: $(grep -iE 'preparing build cache|writing cache|exporting cache|ignore' $S/build1.log | tail -3 | tr '\n' '|' | cut -c1-200))" ;; esac
  [ "$cached" -ge 3 ] || bad "second build shows $cached CACHED steps (<3) in ${s2}s (first ${s1}s); cache tags: $cache_tags"
  ev "builder ${img##*/}: build1 ${s1}s, build2 ${s2}s with $cached CACHED steps; registry cache tags $cache_tags; registry $st" ;;
*) bad "unknown stage $1" ;;
esac
HOSTSH

H 60 sudo mkdir -p /var/tmp/smoke >/dev/null; H 20 sudo chown "$(H 10 id -un)" /var/tmp/smoke >/dev/null
B scp "$LOCAL/smoke.env" "$HOST_ID:/var/tmp/smoke/smoke.env" >/dev/null 2>&1 || die "scp smoke.env failed"
B scp "$LOCAL/smoke-host.sh" "$HOST_ID:/var/tmp/smoke/smoke-host.sh" >/dev/null 2>&1 || die "scp smoke-host.sh failed"
rm -rf "$LOCAL"

# hstage <n> <timeout>: runs host stage n in the background on the host and polls, so one boat exec never outlives its limit.
hstage() {
  local n=$1 limit=$2 waited=0 rc
  H 30 sh -c "rm -f /var/tmp/smoke/s$n.rc; setsid nohup sh -c 'sudo bash /var/tmp/smoke/smoke-host.sh $n >/var/tmp/smoke/s$n.log 2>&1; echo \$? >/var/tmp/smoke/s$n.rc' >/dev/null 2>&1 </dev/null &" >/dev/null || { EVID="could not start the stage on the host"; return 1; }
  until rc=$(H 20 sh -c "cat /var/tmp/smoke/s$n.rc 2>/dev/null") && [ -n "${rc//[[:space:]]/}" ]; do
    waited=$((waited + 5)); [ $waited -le "$limit" ] || { EVID="no result after ${limit}s; last log: $(H 20 sh -c "tail -n 3 /var/tmp/smoke/s$n.log" | tr '\n' '|' | cut -c1-300)"; return 1; }
    sleep 5
  done
  EVID=$(H 20 sh -c "grep '^EVIDENCE: ' /var/tmp/smoke/s$n.log | tail -1" | sed 's/^EVIDENCE: //')
  [ -n "$EVID" ] || EVID="no evidence line; log tail: $(H 20 sh -c "tail -n 3 /var/tmp/smoke/s$n.log" | tr '\n' '|' | cut -c1-300)"
  [ "$(printf '%s' "$rc" | tr -d '[:space:]')" = 0 ]
}

s5() {
  local got
  got=$(H 30 sudo "$HOST_BIN" -version | head -1) || { EVID="cell -version failed: $got"; return 1; }
  EVID="cell -version: $got"
  [ -n "$EXPECT" ] || { EVID="$EVID (no --expect-version given: only checked that it runs)"; return 0; }
  case "$got" in "$EXPECT"*) return 0 ;; *) EVID="$EVID; expected it to start with '$EXPECT'"; return 1 ;; esac
}

s6() {
  local up1 up2 img1 img2 enr ident n=0
  up1=$(H 20 sh -c "cut -d. -f1 /proc/uptime") || { EVID="no uptime before stop"; return 1; }
  img1=$(H 30 sudo docker images -q | sort -u | wc -l | tr -d '[:space:]')
  B stop "$HOST_ID" >/dev/null 2>&1 || { EVID="boat stop failed"; return 1; }
  until B resume "$HOST_ID" >/dev/null 2>&1; do
    n=$((n + 1)); [ $n -le 20 ] || { EVID="boat resume not accepted after 20 tries (the stop is still archiving?)"; return 1; }
    sleep 15
  done
  wait_exec 60 || { EVID="host does not answer exec 5 minutes after resume"; return 1; }
  up2=$(H 20 sh -c "cut -d. -f1 /proc/uptime")
  img2=$(H 30 sudo docker images -q | sort -u | wc -l | tr -d '[:space:]')
  enr=$(H 20 systemctl is-active kodus-cell-enroll.service | tr -d '[:space:]')
  ident=$(H 20 sh -c "sudo test -e /etc/kodus/cell/identity/cert.pem && echo present || echo absent")
  EVID="uptime ${up1}s -> ${up2}s; docker images $img1 -> $img2; kodus-cell-enroll.service=$enr; identity cert $ident"
  if [ "${up2:-999999}" -lt "${up1:-0}" ]; then EVID="$EVID (rebooted)"; else
    EVID="$EVID (not rebooted: resume restored the running VM)"
    [ "$REQUIRE_REBOOT" = 0 ] || { EVID="$EVID: --require-reboot and uptime did not reset"; return 1; }
  fi
  [ "$img1" = "$img2" ] && [ "$img2" -gt 0 ] || { EVID="$EVID: Docker images did not survive"; return 1; }
  [ "$ident" = absent ] || { EVID="$EVID: the host has an identity, the enroll unit is skipped by design"; return 1; }
  [ "$enr" = activating ] || { EVID="$EVID: expected activating (waiting for /tmp/kodus-enroll.json)"; return 1; }
}

want() { [ -z "$ONLY" ] || case ",$ONLY," in *",$1,"*) true ;; *) false ;; esac; }
run_stage() { # n title fn args...
  local n=$1 title=$2 t0 res
  shift 2
  want "$n" || return 0
  t0=$(date +%s)
  EVID=""
  if "$@"; then res=PASS; else res=FAIL; FAILS=$((FAILS + 1)); fi
  printf '%s  %s %s (%ss): %s\n' "$res" "$n" "$title" "$(( $(date +%s) - t0 ))" "$EVID"
}

T0=$(date +%s)
run_stage 1 "runsc registered in docker"          hstage 1 120
run_stage 2 "runsc to runsc by IP on a user net"  hstage 2 300
run_stage 3 "registry under runsc takes 1.5 GB"   hstage 3 1500
run_stage 4 "buildkit export/import cache twice"  hstage 4 1500
run_stage 5 "cell binary version"                 s5
run_stage 6 "stop/resume: uptime, images, enroll" s6
log "total $(( $(date +%s) - T0 ))s, $FAILS failed, host $HOST_ID"
stop_host
[ "$FAILS" = 0 ]
