#!/usr/bin/env bash
# Host side of "the cell starts again when a unit it requires failed its first start" for a dev cell base on boat
# (root on the host). Pushed and run by build-cell-base.sh; not used by the cell.
#
# Why: kodus-cell.service requires kodus-cell-enroll, kodus-cell-injector, docker and binds to kodus-cell-egress. When one
# of them fails its first start at boot, systemd fails the cell's start job with result 'dependency', and the cell's own
# Restart=on-failure does not cover that: the cell is never started again, even once the unit that failed is back
# (dev 2026-12-03: a shard host whose journal held only "Dependency failed for kodus-cell.service", lost to the fleet's
# registration timeout ten minutes later; about 3-5% of hosts).
#
#   kick      the timer's action. Does nothing once the cell has been active since this boot (an update or a seal that stops
#             it later is never fought) or while a start job of the cell is queued (enroll waiting for the fleet). Else it
#             logs the failed units, resets them, and starts the cell again (which starts what it requires again), at most
#             KODUS_CELL_START_RETRY_MAX times per boot (default 12, one every 20 s: four minutes), then gives up and says so.
#   install   write /usr/local/sbin/kodus-cell-start-retry, kodus-cell-start-retry.service and .timer, enable the timer.
set -euo pipefail

BIN=/usr/local/sbin/kodus-cell-start-retry
UNIT=kodus-cell-start-retry
CELL=kodus-cell.service
SYSTEMCTL=${KODUS_SYSTEMCTL:-systemctl}
STATE=${KODUS_CELL_START_RETRY_STATE:-/run/kodus-cell-start-retry}
MAX=${KODUS_CELL_START_RETRY_MAX:-12}

log() { printf 'cell-start-retry: %s\n' "$*" >&2; }
die() { log "FAIL: $*"; exit 1; }
state_of() { "$SYSTEMCTL" show "$CELL" -p ActiveState --value 2>/dev/null || true; }
queued() { "$SYSTEMCTL" list-jobs --no-legend --no-pager 2>/dev/null | grep -q "[[:space:]]$CELL[[:space:]]"; }
failed_units() { "$SYSTEMCTL" --failed --no-legend --no-pager --plain 2>/dev/null | awk '{print $1}' | grep -E '^[A-Za-z0-9@._:-]+$' | head -8 | tr '\n' ' ' | sed 's/ $//'; }
stop_timer() { "$SYSTEMCTL" stop --no-block "$UNIT.timer" >/dev/null 2>&1 || true; }

cmd_kick() {
  mkdir -p "$STATE"
  [ -f "$STATE/done" ] && return 0
  case "$(state_of)" in
    active|reloading)
      touch "$STATE/done"
      [ -f "$STATE/count" ] && log "cell.start_retry.recovered attempts=$(cat "$STATE/count")"
      stop_timer
      return 0 ;;
    activating|deactivating) return 0 ;;
  esac
  queued && return 0
  local n
  n=$(( $(cat "$STATE/count" 2>/dev/null || echo 0) + 1 ))
  if [ "$n" -gt "$MAX" ]; then
    touch "$STATE/done"
    log "cell.start_retry.gave_up attempts=$MAX failed_units=[$(failed_units)]"
    stop_timer
    return 1
  fi
  echo "$n" >"$STATE/count"
  log "cell.start_retry attempt=$n/$MAX cell=$(state_of) failed_units=[$(failed_units)]"
  "$SYSTEMCTL" reset-failed >/dev/null 2>&1 || true
  "$SYSTEMCTL" start --no-block "$CELL"
}

cmd_install() {
  [ "$(id -u)" = 0 ] || die "run as root"
  install -m 0755 -o root -g root "$0" "$BIN"
  cat >"/etc/systemd/system/$UNIT.service" <<EOF
# Dev cell base (build-cell-base.sh): start the cell again when a unit it requires failed its first start at boot.
[Unit]
Description=Start the Kody Runtime cell again after a dependency failed at boot

[Service]
Type=oneshot
ExecStart=$BIN kick
EOF
  cat >"/etc/systemd/system/$UNIT.timer" <<EOF
# Dev cell base (build-cell-base.sh): every 20 s from 45 s after boot, until the cell has been active once (cell-start-retry.sh).
[Unit]
Description=Start the Kody Runtime cell again after a dependency failed at boot

[Timer]
OnBootSec=45s
OnUnitInactiveSec=20s
AccuracySec=1s

[Install]
WantedBy=timers.target
EOF
  "$SYSTEMCTL" daemon-reload
  "$SYSTEMCTL" enable "$UNIT.timer" >/dev/null 2>&1 || die "systemctl enable $UNIT.timer failed"
  "$SYSTEMCTL" is-enabled --quiet "$UNIT.timer" || die "$UNIT.timer is not enabled"
  log "installed $UNIT.timer (enabled)"
}

case "${1:-}" in
  kick) cmd_kick ;;
  install) cmd_install ;;
  *) echo "usage: $0 kick|install" >&2; exit 2 ;;
esac
