#!/usr/bin/env bash
# Builds the Kody Runtime cell base on agent37 from this tree, and nothing else: a VM (agent37-ubuntu, type vm) with
# Docker, gVisor, the cell's binaries and hostinit built here from HEAD, the builder image built on the VM from
# apps/runtime-cell/builder-image, and the cell installed by kodus-installer's cell-host.sh (a git ref of it) as a fleet
# host that enrolls at first boot (base-setup.sh). Sealed, it is saved as a workspace template; the VM it was built on
# is deleted.
#
#   build-cell-base.sh --name NAME [--dev] [--installer DIR] [--installer-ref REF] [--disk-gb N] [--keep] [--dry-run]
#   build-cell-base.sh --pack-only DIR [--version V] [--installer DIR] [--installer-ref REF]
#   build-cell-base.sh --from-package DIR --name NAME [--new-only] [--expect-version V] [--disk-gb N] [--keep]
#
#   --name NAME        the template (a name used before gets its next revision)
#   --dev              the cell runs with -dev (the dev mirror's personal token, images by tag); never for production
#   --installer DIR    a kodus-installer checkout (default: ../kodus-installer next to this repository)
#   --installer-ref    the installer's commit, branch or tag to pack (default: HEAD of DIR); a clean archive, never
#                      the working tree
#   --disk-gb N        the data disk (default 100, agent37's largest for a VM): images, build state, the mirror
#   --keep             keep the build VM (its id is printed) instead of deleting it
#   --dry-run          build and pack, print what it would do, create nothing
#   --pack-only DIR    steps 1-2 only: write DIR/pkg.tgz and DIR/pkg.env (version, commits, sha256), create nothing.
#                      Refuses a dirty tree: a package that leaves this machine is built from a commit
#   --version V        the cell's version stamp (default dev-a37-<commit>)
#   --from-package DIR steps 3-7 from a package --pack-only wrote (its sha256 checked first): no go, git or installer
#                      needed. The Cloud build task runs this way (docker/runtime-cell-base)
#   --new-only         refuse a NAME agent37 already holds, instead of saving its next revision
#   --expect-version V refuse a package whose version is not V, before any VM; with --new-only, a NAME agent37
#                      already holds (ready, of this package) is booted and checked instead: exit 3 when its cell is V
#                      (nothing built)
#
# Every saved template is checked before the script succeeds: a throwaway VM boots from it (no enrollment: the fleet
# hands that over as KODUS_ENROLL, entrypoint.sh) and its cell -version must be the package's version.
# The agent37 key is read from AGENT37_KEY_FILE (default ~/.agent37/key) into curl through a file descriptor: it is
# never on a command line, in the environment of a child, or printed. Needs go, git, curl, python3, tar, rsync and
# sha256sum or shasum; --from-package needs only curl, python3 and sha256sum or shasum.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../../.." && pwd)
API=https://api.agent37.com
SANDBOX=https://sandbox.agent37.app
KEY_FILE=${AGENT37_KEY_FILE:-$HOME/.agent37/key}
RECV_PORT=8090
NAME='' DEV=0 KEEP=0 DRY=0 DISK=100 PACK_ONLY='' FROM_PKG='' VERSION_ARG='' NEW_ONLY=0 EXPECT='' OUTCOME=''
INSTALLER="$ROOT/../kodus-installer" INSTALLER_REF=HEAD

while [ $# -gt 0 ]; do
  case "$1" in
    --name) NAME=${2:-}; shift 2 ;;
    --dev) DEV=1; shift ;;
    --installer) INSTALLER=${2:-}; shift 2 ;;
    --installer-ref) INSTALLER_REF=${2:-}; shift 2 ;;
    --disk-gb) DISK=${2:-}; shift 2 ;;
    --keep) KEEP=1; shift ;;
    --dry-run) DRY=1; shift ;;
    --pack-only) PACK_ONLY=${2:-}; shift 2 ;;
    --from-package) FROM_PKG=${2:-}; shift 2 ;;
    --version) VERSION_ARG=${2:-}; shift 2 ;;
    --new-only) NEW_ONLY=1; shift ;;
    --expect-version) EXPECT=${2:-}; shift 2 ;;
    *) echo "unknown argument $1 (see the header of $0)" >&2; exit 2 ;;
  esac
done

log() { printf '[build-cell-base] %s\n' "$*"; }
die() {
  printf '[build-cell-base] FAIL: %s\n' "$*" >&2
  exit 1
}

[ -z "$PACK_ONLY" ] || [ -z "$FROM_PKG" ] || die "--pack-only and --from-package are two halves of one build: pass one"
[ -z "$PACK_ONLY" ] || { [ "$DEV$KEEP$DRY$NEW_ONLY" = 0000 ] && [ -z "$NAME" ]; } || die "--pack-only creates nothing: no --name, --dev, --keep, --dry-run or --new-only"
[ -z "$FROM_PKG" ] || [ -z "$VERSION_ARG" ] || die "--version is the package's (--pack-only)"
[ -n "$PACK_ONLY" ] || [[ $NAME =~ ^[a-z][a-z0-9-]{1,62}$ ]] || die "--name: 2 to 63 lowercase letters, digits and hyphens, starting with a letter"
[ -z "$EXPECT" ] || { [ -n "$FROM_PKG" ] && [[ $EXPECT =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]]; } || die "--expect-version: a version (1 to 64 letters, digits, dots, underscores and hyphens), with --from-package"
[[ $DISK =~ ^[0-9]+$ ]] && [ "$DISK" -ge 20 ] && [ "$DISK" -le 100 ] || die "--disk-gb: 20 to 100"
[ -z "$VERSION_ARG" ] || [[ $VERSION_ARG =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] || die "--version: 1 to 64 letters, digits, dots, underscores and hyphens"
TOOLS=(curl python3)
[ -n "$FROM_PKG" ] || TOOLS+=(go git tar rsync)
for c in "${TOOLS[@]}"; do command -v "$c" >/dev/null || die "$c is not installed"; done
command -v sha256sum >/dev/null || command -v shasum >/dev/null || die "neither sha256sum nor shasum is installed"
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
[ "$DRY" = 1 ] || [ -n "$PACK_ONLY" ] || [ -r "$KEY_FILE" ] || die "no agent37 key at $KEY_FILE"

if [ -n "$FROM_PKG" ]; then
  # pkg.env is data, never sourced: four known keys, each checked.
  [ -r "$FROM_PKG/pkg.tgz" ] && [ -r "$FROM_PKG/pkg.env" ] || die "$FROM_PKG has no pkg.tgz and pkg.env (--pack-only writes them)"
  VERSION='' SHA='' INSTALLER_SHA='' SUM=''
  while IFS='=' read -r k v; do
    case "$k" in
      VERSION) [[ $v =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] && VERSION=$v ;;
      SHA) [[ $v =~ ^[0-9a-f]{9}$ ]] && SHA=$v ;;
      INSTALLER_SHA) [[ $v =~ ^[0-9a-f]{9}$ ]] && INSTALLER_SHA=$v ;;
      SUM) [[ $v =~ ^[0-9a-f]{64}$ ]] && SUM=$v ;;
      *) die "pkg.env: unknown key $k" ;;
    esac
  done <"$FROM_PKG/pkg.env"
  [ -n "$VERSION" ] && [ -n "$SHA" ] && [ -n "$INSTALLER_SHA" ] && [ -n "$SUM" ] || die "pkg.env: VERSION, SHA, INSTALLER_SHA and SUM, each well formed"
  [ "$(sha256 "$FROM_PKG/pkg.tgz")" = "$SUM" ] || die "pkg.tgz does not match the sha256 in pkg.env"
  # The image the stack runs is the one Terraform last applied: a release whose image PR is not applied yet would save
  # the old cell under the new name.
  [ -z "$EXPECT" ] || [ "$VERSION" = "$EXPECT" ] || die "the package is $VERSION, not $EXPECT: apply the cell base image of that commit first"
else
  git -C "$INSTALLER" rev-parse --verify -q "$INSTALLER_REF^{commit}" >/dev/null || die "$INSTALLER has no commit $INSTALLER_REF"
  SHA=$(git -C "$ROOT" rev-parse --short=9 HEAD)
  if [ -n "$(git -C "$ROOT" status --porcelain -- apps/runtime-cell scripts/runtime/dev-agent37)" ]; then # new files count
    [ -z "$PACK_ONLY" ] || die "apps/runtime-cell or scripts/runtime/dev-agent37 has changes: --pack-only packs a commit"
    SHA="$SHA-dirty"
  fi
  INSTALLER_SHA=$(git -C "$INSTALLER" rev-parse --short=9 "$INSTALLER_REF^{commit}")
  VERSION=${VERSION_ARG:-dev-a37-$SHA}
fi
STAGE=$(mktemp -d "${TMPDIR:-/tmp}/kodus-cell-base.XXXXXX")
PKG="$STAGE/pkg.tgz"
[ -z "$FROM_PKG" ] || PKG="$FROM_PKG/pkg.tgz"
ID=''

# a37 and sbx: the control plane (Bearer) and the sandbox plane (X-Agent37-Key), the key through a descriptor.
a37() { curl -sS --fail-with-body -m 120 -H @<(printf 'Authorization: Bearer %s\n' "$(cat "$KEY_FILE")") -H 'Content-Type: application/json' "$@"; }
sbx() { curl -sS --fail-with-body -H @<(printf 'X-Agent37-Key: %s\n' "$(cat "$KEY_FILE")") "$@"; }
json() { python3 -I -c 'import json,sys; d=json.load(sys.stdin)
for k in sys.argv[1].split("."): d = d[k] if d is not None else None
print("" if d is None else d)' "$1"; }

# vm_exec TIMEOUT COMMAND: runs COMMAND (sh) on the VM; prints its output, returns its exit code.
vm_exec() {
  local out code
  out=$(python3 -I -c 'import json,sys; print(json.dumps({"command": sys.argv[1], "timeout": int(sys.argv[2])}))' "$2" "$1" |
    sbx -m $(($1 + 60)) -H 'Content-Type: application/json' -X POST "$SANDBOX/v1/instances/$ID/exec" --data-binary @-) || return 1
  printf '%s' "$out" | json stdout
  printf '%s' "$out" | json stderr >&2
  code=$(printf '%s' "$out" | json exit_code)
  return "${code:-1}"
}

# vm_bg COMMAND: starts COMMAND (sh) on the VM in the background (agent37 exec `background`) and returns at once.
vm_bg() {
  python3 -I -c 'import json,sys; print(json.dumps({"command": sys.argv[1], "background": True}))' "$1" |
    sbx -m 60 -H 'Content-Type: application/json' -X POST "$SANDBOX/v1/instances/$ID/exec" --data-binary @- >/dev/null
}

# boot_and_check TEMPLATE: boots a throwaway VM from TEMPLATE (ID, so cleanup deletes it) and checks that its cell's
# -version is $VERSION. No KODUS_ENROLL: the VM never enrolls, never reaches the hub, never takes a Run.
boot_and_check() {
  local t=$1 body out v
  body=$(python3 -I -c 'import json,sys; print(json.dumps({"template": sys.argv[1], "type": "vm",
    "resources": {"cpu": 4, "memory": 16, "disk": int(sys.argv[2])}, "name": "kodus-base-check-" + sys.argv[1][:20],
    "metadata": {"kodus": "cell-base-check", "base": sys.argv[1]}, "auto_sleep": True, "idle_timeout_seconds": 3600,
    "auto_delete_seconds": 3600}))' "$t" "$DISK")
  ID=$(printf '%s' "$body" | a37 -X POST "$API/v1/instances" --data-binary @- | json id)
  [ -n "$ID" ] || die "agent37 returned no instance id for a VM from $t"
  log "   check VM $ID from $t"
  out=''
  for _ in $(seq 1 20); do
    out=$(vm_exec 60 '/opt/kodus-cell/current/bin/cell -version' 2>/dev/null) && break
    out=''
    sleep 15
  done
  [ -n "$out" ] || die "a VM from $t did not run its cell -version in 5 minutes"
  v=${out%% *}
  log "   cell -version: $out"
  [ "$v" = "$VERSION" ] || die "a VM from $t runs cell $v, not $VERSION"
  a37 -X DELETE "$API/v1/instances/$ID" >/dev/null || log "could not delete the check VM $ID (it deletes itself after an hour stopped)"
  ID=''
}

cleanup() {
  local rc=$?
  # 3 says one thing only (the release workflow reads nothing else): a held template checked. Any other 3 (curl's
  # malformed URL, a remote command's code through vm_exec) is a failure.
  [ "$rc" != 3 ] || [ "$OUTCOME" = existing ] || rc=1
  rm -rf "$STAGE"
  if [ -n "$ID" ] && [ "$KEEP" = 0 ]; then
    log "deleting the build VM $ID"
    a37 -X DELETE "$API/v1/instances/$ID" >/dev/null || log "could not delete $ID: delete it by hand (it deletes itself after an hour stopped)"
  elif [ -n "$ID" ]; then
    log "kept the build VM $ID"
  fi
  exit $rc
}
trap cleanup EXIT

if [ -z "$FROM_PKG" ]; then
log "1/7 binaries from $SHA (linux/amd64, release flags), version $VERSION"
MOD=github.com/kodustech/kodus-ai/apps/runtime-cell
mkdir -p "$STAGE/pkg/bin"
for b in cell egress injector observer reaper hostinit; do
  (cd "$ROOT/apps/runtime-cell" && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 GOFLAGS=-mod=readonly GOMAXPROCS=2 go build -p 2 -trimpath \
    -buildvcs=true -ldflags "-s -w -buildid= -X $MOD/internal/version.Version=$VERSION -X $MOD/internal/version.Commit=$SHA" \
    -o "$STAGE/pkg/bin/$b" "./cmd/$b")
done

log "2/7 the package: installer $INSTALLER_SHA (git archive), builder and browser image contexts, entrypoint, base-setup"
mkdir -p "$STAGE/pkg/installer"
# scripts/runtime/lib.sh sources scripts/license-lib.sh where the installer has one: packed with it, or cell-host.sh
# stops at its first line. An installer from before it (the last one with the fleet-host path, --fleet-bootstrap) has none.
INSTALLER_PATHS=(scripts/runtime runtime)
git -C "$INSTALLER" cat-file -e "$INSTALLER_REF:scripts/license-lib.sh" 2>/dev/null && INSTALLER_PATHS+=(scripts/license-lib.sh)
git -C "$INSTALLER" archive --format=tar "$INSTALLER_REF" "${INSTALLER_PATHS[@]}" | tar -x -C "$STAGE/pkg/installer"
cp -R "$ROOT/apps/runtime-cell/builder-image" "$STAGE/pkg/builder-image"
# The browser runner (ADR-071): without it the cell runs no browser probe, so a Run records no screen and no video.
rsync -a --exclude node_modules "$ROOT/apps/runtime-cell/browser-runner/" "$STAGE/pkg/browser-runner/"
cp "$HERE/entrypoint.sh" "$HERE/base-setup.sh" "$STAGE/pkg/"
# No macOS metadata in the package (bsdtar would add xattr headers GNU tar warns about). GNU tar (a Linux runner,
# the Cloud package, .github/workflows/runtime-cell-base-image.yml) has no --no-mac-metadata and adds none.
TAR_FLAGS=(--no-xattrs)
grep -q bsdtar <<<"$(tar --version 2>/dev/null)" && TAR_FLAGS+=(--no-mac-metadata)
COPYFILE_DISABLE=1 tar "${TAR_FLAGS[@]}" -C "$STAGE" -czf "$STAGE/pkg.tgz" pkg
SUM=$(sha256 "$STAGE/pkg.tgz")
log "   pkg.tgz $(du -h "$STAGE/pkg.tgz" | cut -f1) sha256 $SUM"

if [ -n "$PACK_ONLY" ]; then
  mkdir -p "$PACK_ONLY"
  cp "$STAGE/pkg.tgz" "$PACK_ONLY/pkg.tgz"
  printf 'VERSION=%s\nSHA=%s\nINSTALLER_SHA=%s\nSUM=%s\n' "$VERSION" "$SHA" "$INSTALLER_SHA" "$SUM" >"$PACK_ONLY/pkg.env"
  log "packed: $PACK_ONLY/pkg.tgz and pkg.env (version $VERSION, installer $INSTALLER_SHA)"
  exit 0
fi
else
  log "1-2/7 package $VERSION from $FROM_PKG (cell $SHA, installer $INSTALLER_SHA, sha256 $SUM)"
fi

if [ "$DRY" = 1 ]; then
  log "dry run: would create a VM (agent37-ubuntu, vm, 4 vCPU, 16 GB, ${DISK} GB), push pkg.tgz, run base-setup.sh$([ "$DEV" = 1 ] && echo ' --dev'), snapshot it as $NAME, delete the VM, boot a VM from $NAME and check its cell -version"
  exit 0
fi

if [ "$NEW_ONLY" = 1 ]; then
  # 404: agent37 holds no template by that name (the fleet's agent37 provider reads it the same way).
  code=$(curl -sS -m 60 -o /dev/null -w '%{http_code}' -H @<(printf 'Authorization: Bearer %s\n' "$(cat "$KEY_FILE")") \
    "$API/v1/templates/$NAME") || die "could not ask agent37 for the template $NAME"
  case "$code" in
    404) ;;
    200)
      [ -n "$EXPECT" ] || die "agent37 already holds a template $NAME: a new base gets a new name (--new-only)"
      # A rerun of the same release: nothing is built; the template agent37 holds must carry the expected cell.
      # Its description is the one step 6 writes: the same cell and the same installer, or it is another base.
      tpl=$(a37 "$API/v1/templates/$NAME") || die "could not read the template $NAME"
      # Only a template step 6 finished: a snapshot that failed or is still being taken is no base to reuse or boot.
      st=$(printf '%s' "$tpl" | json status 2>/dev/null) || st=''
      [ "$st" = ready ] || die "agent37 holds a template $NAME that is '${st:-no status}', not ready: delete it or build under a new name"
      held=$(printf '%s' "$tpl" | json description) || die "could not read the template $NAME"
      want="kodus cell base $VERSION, installer $INSTALLER_SHA"
      [ "$held" = "$want" ] || die "agent37 already holds a template $NAME of another base ('$held', not '$want'): a new base gets a new name"
      log "agent37 already holds a template $NAME ($held): booting it to check its cell is $EXPECT (nothing is built)"
      boot_and_check "$NAME"
      log "template $NAME holds cell $EXPECT: nothing to build"
      OUTCOME=existing
      exit 3
      ;;
    *) die "agent37 answered $code for the template $NAME" ;;
  esac
fi

log "3/7 the build VM (agent37-ubuntu, vm, 4 vCPU / 16 GB / ${DISK} GB)"
# Asleep after an hour without traffic, deleted after an hour asleep: a build that died does not leave a VM billing.
body=$(python3 -I -c 'import json,sys; print(json.dumps({"template": "agent37-ubuntu", "type": "vm",
  "resources": {"cpu": 4, "memory": 16, "disk": int(sys.argv[1])}, "name": "kodus-base-build-" + sys.argv[2][:20],
  "metadata": {"kodus": "cell-base-build", "base": sys.argv[2]}, "auto_sleep": True, "idle_timeout_seconds": 3600,
  "auto_delete_seconds": 3600}))' "$DISK" "$NAME")
ID=$(printf '%s' "$body" | a37 -X POST "$API/v1/instances" --data-binary @- | json id)
[ -n "$ID" ] || die "agent37 returned no instance id"
log "   $ID"

log "4/7 push pkg.tgz (a receiver on :$RECV_PORT behind agent37's key, only for this push)"
vm_exec 60 "mkdir -p /root/in && cat > /root/recv.py <<'PY'
import http.server, os, sys
DEST = '/root/in'
class H(http.server.BaseHTTPRequestHandler):
    def do_PUT(self):
        name = os.path.basename(self.path)
        if name != 'pkg.tgz':
            self.send_response(400); self.end_headers(); return
        n = int(self.headers.get('Content-Length', '0'))
        tmp = os.path.join(DEST, '.' + name)
        with open(tmp, 'wb') as f:
            left = n
            while left > 0:
                b = self.rfile.read(min(1 << 20, left))
                if not b: break
                f.write(b); left -= len(b)
        if left:
            self.send_response(400); self.end_headers(); return
        os.replace(tmp, os.path.join(DEST, name))
        self.send_response(201); self.end_headers()
    def log_message(self, *a): pass
http.server.ThreadingHTTPServer(('0.0.0.0', int(sys.argv[1])), H).serve_forever()
PY
(setsid python3 /root/recv.py $RECV_PORT >/dev/null 2>&1 </dev/null &); sleep 1; echo receiver up" >/dev/null
for i in 1 2 3 4 5; do
  sbx -m 600 -o /dev/null -T "$PKG" "https://$ID-$RECV_PORT.agent37.app/pkg.tgz" && break
  [ "$i" -lt 5 ] || die "could not push pkg.tgz"
  sleep 3
done
vm_exec 120 "pkill -f '^python3 /root/recv.py' || true; rm -f /root/recv.py
echo '$SUM  /root/in/pkg.tgz' | sha256sum -c --quiet - && rm -rf /root/stage && mkdir -p /root/stage && tar -xzf /root/in/pkg.tgz -C /root/stage && rm -f /root/in/pkg.tgz && echo pushed" ||
  die "pkg.tgz did not arrive whole (sha256 $SUM)"

log "5/7 base-setup.sh on the VM (the builder image compiles BuildKit: several minutes)"
vm_bg "bash /root/stage/pkg/base-setup.sh /root/stage/pkg $([ "$DEV" = 1 ] && echo --dev) >/root/base-setup.log 2>&1 </dev/null; echo \"exit=\$?\" >>/root/base-setup.log" ||
  die "could not start base-setup.sh"
for _ in $(seq 1 12); do
  # shellcheck disable=SC2016 # expands on the VM
  poll=$(vm_exec 590 'for i in $(seq 1 110); do grep -q "^exit=" /root/base-setup.log && break; sleep 5; done; grep -q "^exit=" /root/base-setup.log && echo finished') || true
  grep -qx finished <<<"$poll" && break
done
vm_exec 60 'cat /root/base-setup.log' | sed 's/^/   /'
last=$(vm_exec 30 'tail -1 /root/base-setup.log') || true
grep -qx 'exit=0' <<<"$last" || die "base-setup.sh failed (its log is above)"
vm_exec 60 'rm -rf /root/stage /root/in /root/base-setup.log; sync' >/dev/null

log "6/7 snapshot as $NAME"
desc="kodus cell base $VERSION, installer $INSTALLER_SHA$([ "$DEV" = 1 ] && echo ', -dev' || true)"
printf '{"name": "%s", "description": "%s"}' "$NAME" "$desc" | a37 -X POST "$API/v1/instances/$ID/snapshot" --data-binary @- >/dev/null
for _ in $(seq 1 120); do
  st=$(a37 "$API/v1/templates/$NAME" | json status)
  [ "$st" = ready ] && break
  sleep 10
done
[ "$st" = ready ] || die "template $NAME is $st after 20 minutes"
if [ "$KEEP" = 0 ]; then
  log "   deleting the build VM $ID"
  a37 -X DELETE "$API/v1/instances/$ID" >/dev/null || log "could not delete $ID: it deletes itself after an hour stopped"
else
  log "   kept the build VM $ID"
fi
ID=''
boot_and_check "$NAME"

log "7/7 done: template $NAME ($desc) is ready, and a VM from it runs cell $VERSION"
