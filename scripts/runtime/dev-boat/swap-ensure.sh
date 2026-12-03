#!/usr/bin/env bash
# Host side of "the cell host has a swapfile of N GiB at boot" for a dev cell base on boat (root on the host).
# Pushed and run by build-cell-base.sh --swap-gb N (gvisor backend); not used by the cell.
#
# Why: the cell caps each compose service's memory and lets it swap as much again (memory+swap = 2x). boat gives a
# host a 2 GiB swapfile, so a service at its cap is OOM-killed inside its cgroup while the host still has GiBs free.
# Measured on a large host (16 GB) with a Firebase emulator suite: the app service hit its 9.32 GiB cap and its Java
# emulator was killed; with a 16 GiB swapfile it stayed at the cap, spilled ~9 GiB of idle function workers to disk and
# the specs passed. The file is made at boot (fallocate is instant), not stored in the snapshot, and boat restores the
# snapshot's files after boot, so /etc/fstab would not be read: a boot unit ordered before the cell does it.
#
#   ensure N  make /var/lib/kodus-swap/swapfile of N GiB if it is missing or of another size, and swapon it.
#             Idempotent; the boot action. Exit 1 when it is not active afterwards.
#   install N write /usr/local/sbin/kodus-swap-ensure and kodus-swap.service, enable it, run ensure once.
set -euo pipefail

FILE=/var/lib/kodus-swap/swapfile
UNIT=kodus-swap.service
BIN=/usr/local/sbin/kodus-swap-ensure

die() { echo "swap-ensure: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || die "run as root"

gib() { [[ "${1:-}" =~ ^[1-9][0-9]{0,2}$ ]] || die "size must be a whole number of GiB, got '${1:-}'"; echo "$1"; }

active() { swapon --show=NAME --noheadings 2>/dev/null | grep -qx "$FILE"; }

cmd_ensure() {
  local n bytes
  n=$(gib "${1:-}")
  bytes=$((n * 1024 * 1024 * 1024))
  if [ -f "$FILE" ] && [ "$(stat -c %s "$FILE")" != "$bytes" ]; then
    active && swapoff "$FILE"
    rm -f "$FILE"
  fi
  if [ ! -f "$FILE" ]; then
    install -d -m 0700 "$(dirname "$FILE")"
    fallocate -l "$bytes" "$FILE" || dd if=/dev/zero of="$FILE" bs=1M count=$((n * 1024)) status=none
    chmod 0600 "$FILE"
    mkswap "$FILE" >/dev/null
  fi
  active || swapon "$FILE"
  active || die "$FILE is not active"
  echo "swap-ensure: $FILE ($n GiB) active"
}

cmd_install() {
  local n
  n=$(gib "${1:-}")
  install -m 0755 -o root -g root "$0" "$BIN"
  cat >"/etc/systemd/system/$UNIT" <<EOF
# Dev cell base (build-cell-base.sh --swap-gb): a swapfile the capped compose services can spill to.
[Unit]
Description=Kodus cell host swapfile ($n GiB)
Before=kodus-cell-enroll.service kodus-cell.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=$BIN ensure $n

[Install]
WantedBy=multi-user.target kodus-cell.target
EOF
  systemctl daemon-reload
  systemctl enable "$UNIT" >/dev/null 2>&1 || die "systemctl enable $UNIT failed"
  systemctl is-enabled --quiet "$UNIT" || die "$UNIT is not enabled"
  systemctl restart "$UNIT" || die "$UNIT failed (journalctl -u $UNIT)"
  active || die "$FILE is not active after install"
  swapon --show
}

case "${1:-}" in
  ensure) cmd_ensure "${2:-}" ;;
  install) cmd_install "${2:-}" ;;
  *) die "usage: swap-ensure.sh ensure|install <GiB>" ;;
esac
