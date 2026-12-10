#!/bin/bash
# The cell base's entrypoint on agent37: it replaces the image's /usr/local/bin/agent37-entrypoint.sh (PID 1 runs it
# under tini; base-setup.sh installs it, the snapshot keeps it). Against the image's own:
#   - no desktop (Xtigervnc, xfce, noVNC on 6080): nothing listens that the cell does not need, and its memory is the claims';
#   - hostinit runs the cell's systemd units (an agent37 VM has no systemd), started again if it dies: a new one first
#     kills what the last one left running in this boot (apps/runtime-cell/internal/hostinit);
#   - dockerd stays in the foreground, as in the image: when it dies the instance is dead, not quietly broken.
set -euo pipefail

respawn() {
  local log="$1"
  shift
  while true; do
    "$@" >>"${log}" 2>&1 || true
    sleep 2
  done
}

# Docker's data must live on the data disk ($HOME): the root is an overlayfs, on which image layers do not extract.
DATA="${AGENT37_DOCKER_DATA:-${HOME:-/root}/docker}"
mkdir -p "$DATA" /etc/docker
if [ ! -f /etc/docker/daemon.json ]; then
  printf '{\n  "data-root": "%s"\n}\n' "$DATA" > /etc/docker/daemon.json
fi

# The fleet hands a new host its single-use enrollment (BootstrapPayload, libs/runtime/fleet/host-provider.ts) as the
# instance env KODUS_ENROLL, base64 JSON: agent37 stores env write-only and never returns it from its API. It is
# written where the cell's enroll unit reads and deletes it, only while the host has no identity (the unit's own
# condition), and dropped here before anything starts: dockerd and hostinit never hold it.
if [ -n "${KODUS_ENROLL:-}" ] && [ ! -e /etc/kodus/cell/identity/cert.pem ]; then
  (umask 077 && printf '%s' "$KODUS_ENROLL" | base64 -d >/tmp/.kodus-enroll.json && mv -f /tmp/.kodus-enroll.json /tmp/kodus-enroll.json) ||
    echo "kodus cell base: KODUS_ENROLL is not base64; the host will not enroll" >&2
fi
unset KODUS_ENROLL

# The cell's work dir (build state, BuildKit, views) is an XFS file system in a sparse file on the data disk: an overlay
# upper layer on the data disk's ext4 fails ("operation not permitted"), and the build then runs cold. Mounted here at
# every boot (the snapshot keeps the file, not the mount). A host that cannot mount it starts no cell: it never
# registers and the fleet replaces it, instead of a cell building cold on the ext4 dir underneath.
WORKDISK=/root/kodus-cell.xfs
WORKDIR=/root/kodus-cell
CELL_OK=1
if [ -f "$WORKDISK" ] && ! mountpoint -q "$WORKDIR"; then
  mkdir -p "$WORKDIR"
  mount -o loop,discard,noatime "$WORKDISK" "$WORKDIR" || { CELL_OK=0; echo "kodus cell base: cannot mount $WORKDISK; the cell stays down" >&2; }
fi

if [ "$CELL_OK" = 1 ]; then
  respawn /var/log/kodus-hostinit-boot.log /usr/local/sbin/hostinit boot &
fi

echo "kodus cell base: hostinit started; starting dockerd"
exec dockerd
