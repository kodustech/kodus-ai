#!/usr/bin/env bash
# Runs as root on the agent37 VM a cell base is built on (build-cell-base.sh pushes it with the package it installs).
# Installs the cell from the package as a fleet host that enrolls at first boot, under hostinit (an agent37 VM has no
# systemd), puts the base's entrypoint in place, checks what a host made from it will run, and seals it: no identity,
# token or local key stays on it.
#
#   base-setup.sh PKG_DIR [--dev]
#
# --dev: the cell runs with -dev (a personal token for the dev mirror, images by tag). A production base goes without.
set -euo pipefail

PKG=${1:?usage: base-setup.sh PKG_DIR [--dev]}
DEV=0
[ "${2:-}" = --dev ] && DEV=1
WORKDIR=/root/kodus-cell
# The work dir is XFS (reflink) in a sparse file on the data disk, mounted by the entrypoint at boot. Sized to a share of the
# data disk: the rest is Docker's (the claims' images). Deletions are given back to the data disk (discard).
WORKDISK=/root/kodus-cell.xfs
# 85% of the 100 GB data disk (agent37's maximum): the work dir holds the build state, BuildKit and views, and at 70%
# (~68 GB) a fresh host from the template fell under the build-state floor during its first build and evicted the warm
# state (dev 2026-12-05: free 21405933568 vs floor 21474836480), so every Run built cold.
WORKDISK_PCT=${WORKDISK_PCT:-85}
VIEWS=$WORKDIR/views
BOOTSTRAP=/tmp/kodus-enroll.json
SOCK=/run/kodus-hostinit/control.sock
BUILDER=kodus/runtime-builder:dev-amd64
BROWSER=kodus/runtime-browser:dev-amd64
CELL_ENV=/etc/kodus/cell/cell.env
# What the cell's preflight cannot pass before the host enrolled: the identity and what fleet-finish makes with it.
PRE_ENROLL_FAILS="cell-cert machine-trust observer-tls policy-key trust-roots"

log() { printf '[base-setup] %s\n' "$*"; }
die() {
  printf '[base-setup] FAIL: %s\n' "$*" >&2
  exit 1
}

[ "$(id -u)" = 0 ] || die "run as root"
command -v dockerd >/dev/null || die "no dockerd here: the base starts from agent37-ubuntu, type vm"

log "1/8 what the installer needs (bzip2), the work dir's XFS (xfsprogs), and zstd (the PR image push gzips zstd layers with it)"
export DEBIAN_FRONTEND=noninteractive
if ! command -v bzip2 >/dev/null || ! command -v mkfs.xfs >/dev/null || ! command -v zstd >/dev/null; then
  apt-get update -qq && apt-get install -y -qq bzip2 xfsprogs zstd >/dev/null
fi
command -v zstd >/dev/null || die "no zstd binary: a PR image with a zstd layer would be refused as unscanned_layer"
if ! mountpoint -q "$WORKDIR"; then
  [ ! -e "$WORKDIR" ] || [ -z "$(ls -A "$WORKDIR")" ] || die "$WORKDIR is not empty: the work dir goes on its own XFS"
  disk_kb=$(df -k --output=size /root | tail -1)
  size_gb=$((disk_kb * WORKDISK_PCT / 100 / 1024 / 1024))
  [ "$size_gb" -ge 20 ] || die "the data disk is too small for a ${size_gb} GB work dir"
  truncate -s "${size_gb}G" "$WORKDISK"
  mkfs.xfs -q -f -m reflink=1 "$WORKDISK"
  mkdir -p "$WORKDIR"
  mount -o loop,discard,noatime "$WORKDISK" "$WORKDIR"
fi
[ "$(stat -f -c %T "$WORKDIR")" = xfs ] || die "$WORKDIR is not XFS"
log "   work dir: $(df -h --output=size "$WORKDIR" | tail -1 | tr -d ' ') XFS (reflink) at $WORKDIR"

log "2/8 hostinit, and systemctl and journalctl as hostinit"
install -m 0755 -o root -g root "$PKG/bin/hostinit" /usr/local/sbin/hostinit
ln -sf hostinit /usr/local/sbin/systemctl
ln -sf hostinit /usr/local/sbin/journalctl
mkdir -p /etc/systemd/system
if [ ! -S "$SOCK" ]; then
  (setsid /usr/local/sbin/hostinit boot >>/var/log/kodus-hostinit-boot.log 2>&1 </dev/null &)
  for _ in $(seq 1 20); do
    [ -S "$SOCK" ] && break
    sleep 0.5
  done
fi
systemctl list-jobs >/dev/null || die "hostinit does not answer on $SOCK"

log "3/8 the entrypoint: no desktop, hostinit, dockerd"
install -m 0755 -o root -g root "$PKG/entrypoint.sh" /usr/local/bin/agent37-entrypoint.sh

# Record the VM prerequisites for rootless BuildKit without changing sysctls.
log "builder kernel=$(uname -r) user.max_user_namespaces=$(cat /proc/sys/user/max_user_namespaces 2>/dev/null || echo unavailable) kernel.unprivileged_userns_clone=$(cat /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null || echo absent)"
log "4/8 the builder image (rootless BuildKit with the two patches of apps/runtime-cell/builder-image)"
docker build -q -t "$BUILDER" "$PKG/builder-image" >/dev/null || die "the builder image did not build"
log "   the browser runner image (apps/runtime-cell/browser-runner: Playwright and agent-browser on Chromium)"
docker build -q -t "$BROWSER" "$PKG/browser-runner" >/dev/null || die "the browser runner image did not build"
# The two builds leave ~7.5 GB of build cache in the host daemon, which the cell never builds with: every host made
# from the base, and from each template of it, carried it, and a template with an environment's full build state then
# had no room left for a PR build (disk_capacity, 2026-12-09). The images stay.
docker builder prune -af >/dev/null || die "the host build cache was not pruned"

log "5/8 the cell, by the installer: a fleet host, nothing enrolled, nothing started"
args=(install --fleet-bootstrap "$BOOTSTRAP" --cell-bin-dir "$PKG/bin" --builder-trust --reinstall-runsc --workdir "$WORKDIR")
[ "$DEV" = 0 ] || args+=(--dev-cell)
# The builder and browser images are built here, not published: the installer
# takes KODUS_RUNTIME_*_IMAGE only in test mode (docs/runtime.md, "images that
# do not exist yet"), for this one call; no other hook is set.
(cd "$PKG/installer" && KODUS_RUNTIME_TEST_MODE=1 KODUS_RUNTIME_BUILDER_IMAGE="$BUILDER" KODUS_RUNTIME_BROWSER_IMAGE="$BROWSER" bash scripts/runtime/cell-host.sh "${args[@]}")

log "6/8 the cell's arguments for this host"
# The build state on the data disk (the root is an overlayfs: an overlay's upper layer cannot sit on it), the claims'
# containers and the template builds in runc (the VM per Run is the wall, docs/runtime/proposal-host-boundaries.md),
# and Docker's real data root for the disk watchdog.
mkdir -p "$VIEWS"
[ "$(stat -f -c %T "$VIEWS")" = xfs ] || die "$VIEWS is on $(stat -f -c %T "$VIEWS"), not the work dir's XFS"
probe=$(mktemp -d "$VIEWS/.probe.XXXXXX")
mkdir -p "$probe/l" "$probe/u" "$probe/w" "$probe/m"
mount -t overlay overlay -o "lowerdir=$probe/l,upperdir=$probe/u,workdir=$probe/w" "$probe/m" || die "$VIEWS cannot take an overlay upper layer"
umount "$probe/m"
rm -rf "$probe"
DATA_ROOT=$(docker info --format '{{.DockerRootDir}}')
[ -n "$DATA_ROOT" ] || die "docker info names no data root"
# A claim may ask up to 8 CPUs (the "large" machine size) on a host with fewer: it runs on the host's CPUs, slower,
# instead of being refused (dockergvisor grantedCPUs). Memory is never stretched.
CPUS_MAX=${CPUS_MAX:-8}
# The build-state eviction floor (default 20 GiB, ~29% of the work dir) evicted the warm state a fresh host was booted
# with; 8 GiB stays above the cell's own disk floor (-disk-min-free-gb 5).
BUILD_STATE_MIN_FREE_GB=${BUILD_STATE_MIN_FREE_GB:-8}
# The most BuildKit's GC keeps of a state (-gvisor-build-state-keep, its maxUsedSpace; default 20 GB): a monorepo's state
# with its node_modules layer reached 22 GB, so 20 GB would drop layers a pull request then builds again. The cap has to
# fit the 100 GB disk beside the bake image in Docker, its tarball, the registry seed, the exported cache and a build's
# own writes: with the state at 31 GB a setup ended with 15 GB free on the dev stack (2026-12-19), so 40 GB would run
# it under the 10 GB disk margin. Until the cell wrote maxUsedSpace this bound was a floor and the state had no cap.
BUILD_STATE_KEEP=${BUILD_STATE_KEEP:-25GB}
# -browser-explore: the planner gets browser_explore on the base side (the cell reports browserExplore v1). Without it a
# PR that changes a single-page app's screen has no way to read the page before it writes a probe, and is declined.
# -preview: the cell dials the preview edge when the hub asks; without it a preview URL never reaches the claim.
# -gvisor-prune-host-build-cache: a fleet host is the cell's alone, so the disk watchdog may prune the host daemon's
# build cache too (off by default: on a customer's shared host that cache is theirs).
# -memory-reserve-mb 1024: the hub's placement (candidatePools) assumes this fixed reserve on a fleet host; the cell's
# default reserves what the host already uses at start plus 1024 MB, for hosts shared with other services.
for f in "$CELL_ENV" /opt/kodus-cell/releases/*/cell.env; do
  [ -f "$f" ] || continue
  for flag in "-gvisor-build-state" "-gvisor-build-state-views-dir $VIEWS" "-gvisor-workload-runtime runc" \
    "-gvisor-template-build-runtime runc" "-docker-data-root $DATA_ROOT" "-gvisor-cpus-max $CPUS_MAX" \
    "-gvisor-build-state-min-free-gb $BUILD_STATE_MIN_FREE_GB" "-gvisor-build-state-keep $BUILD_STATE_KEEP" "-browser-explore" "-preview" "-gvisor-prune-host-build-cache" "-memory-reserve-mb 1024"; do
    grep -q -- " ${flag%% *}\( \|\"\)" "$f" || sed -i "/^CELL_ARGS=\"/s|\"\$| $flag\"|" "$f"
  done
done
CELL_ARGS=$(sed -n 's/^CELL_ARGS="\(.*\)"$/\1/p' "$CELL_ENV")
case " $CELL_ARGS " in
  *" -dev "*) [ "$DEV" = 1 ] || die "a production base has -dev in CELL_ARGS" ;;
  *) [ "$DEV" = 0 ] || die "a dev base lost -dev in CELL_ARGS" ;;
esac

log "7/8 checks: every unit runs under hostinit; the cell's preflight with its own arguments"
/usr/local/sbin/hostinit verify /etc/systemd/system
# shellcheck disable=SC2086 # CELL_ARGS is the installer's list of flags, split as systemd splits $CELL_ARGS
pre=$(/opt/kodus-cell/current/bin/cell preflight -config /etc/kodus/cell/cell.yaml $CELL_ARGS 2>&1 || true)
printf '%s\n' "$pre" | sed 's/^/  /'
unexpected=$(printf '%s\n' "$pre" | awk -v ok="$PRE_ENROLL_FAILS" 'BEGIN { n = split(ok, a, " "); for (i = 1; i <= n; i++) allowed[a[i]] = 1 } $1 == "fail" && !($2 in allowed) { print $2 }')
[ -z "$unexpected" ] || die "preflight failed beyond what enrollment brings: $unexpected"
printf '%s\n' "$pre" | grep -q '^warn docker-data-root' && die "the cell watches another disk than Docker writes to"

log "8/8 seal: no identity, token or local key; the build's logs go"
bash /opt/kodus-cell/host/cell-host.sh seal
rm -rf /var/log/kodus-hostinit /var/log/kodus-hostinit-boot.log
# The snapshot keeps the XFS file; a mounted file system in it could be caught half written. The entrypoint mounts it again.
fstrim "$WORKDIR" 2>/dev/null || true
umount "$WORKDIR" || die "cannot unmount $WORKDIR before the snapshot"
sync
log "done: sealed, work dir unmounted; snapshot it now"
