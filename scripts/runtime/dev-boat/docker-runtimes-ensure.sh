#!/usr/bin/env bash
# Host side of "runsc is registered in the running dockerd at boot" for a dev cell base on boat (root on the host).
# Pushed and run by build-cell-base.sh (gvisor backend); not used by the cell.
#
# Why: boat starts dockerd from the boot disk and restores the snapshot's files over it afterwards, so a dockerd
# that was running at restore time never read the /etc/docker/daemon.json that declares runsc (proved on a host from
# kodus-cell-dev-fe4f6d441-gvisor-v58: dockerd started 11:11:27, the restore ran 11:11:59, `docker info` listed only
# runc until `systemctl reload docker`). cell-host.sh fleet-finish reloads Docker after enrollment; this unit does it
# before anything that needs runsc, enrolled or not.
#
#   ensure    daemon.json declares runsc and `docker info` does not list it: daemon-reload, reload docker (SIGHUP, then
#             a restart if that was not enough). Exit 1 when runsc is still not listed. Idempotent; the boot action.
#   install   write /usr/local/sbin/kodus-docker-runtimes-ensure and kodus-docker-runtimes.service, enable it, run
#             ensure once, and fail unless `docker info` lists runsc.
set -euo pipefail

BIN=/usr/local/sbin/kodus-docker-runtimes-ensure
UNIT=kodus-docker-runtimes.service
CONF=/etc/docker/daemon.json
RT=runsc

log() { printf 'docker-runtimes-ensure: %s\n' "$*" >&2; }
die() { log "FAIL: $*"; exit 1; }
listed() { docker info --format '{{json .Runtimes}}' 2>/dev/null | grep -q "\"$RT\""; }
declared() { [ -s "$CONF" ] && grep -q "\"$RT\"" "$CONF"; }

cmd_ensure() {
  declared || die "$CONF does not declare $RT"
  local n=0
  until docker info >/dev/null 2>&1; do
    n=$((n + 1)); [ "$n" -le 30 ] || die "the Docker daemon does not answer"; sleep 1
  done
  if listed; then log "$RT already listed by docker info"; return 0; fi
  log "$CONF declares $RT but the running dockerd does not list it: reload"
  systemctl daemon-reload
  systemctl reload docker || true
  sleep 2
  if ! listed; then
    log "still not listed after reload: restart docker"
    systemctl restart docker
    n=0
    until docker info >/dev/null 2>&1; do
      n=$((n + 1)); [ "$n" -le 30 ] || die "the Docker daemon does not answer after the restart"; sleep 1
    done
  fi
  listed || die "docker info does not list $RT after reload and restart ($(docker info --format '{{json .Runtimes}}' 2>&1 | head -c 300))"
  log "$RT listed by docker info"
}

cmd_install() {
  [ "$(id -u)" = 0 ] || die "run as root"
  declared || die "$CONF does not declare $RT: nothing to ensure (install runsc first)"
  [ -x /usr/local/bin/runsc ] || die "/usr/local/bin/runsc is missing"
  install -m 0755 -o root -g root "$0" "$BIN"
  cat >"/etc/systemd/system/$UNIT" <<EOF
# Dev cell base (build-cell-base.sh): the running dockerd must list runsc before enrollment and the cell start.
[Unit]
Description=Reload Docker if daemon.json declares runsc and dockerd lacks it
After=docker.service
Requires=docker.service
Before=kodus-cell-enroll.service kodus-cell-injector.service kodus-cell-egress.service kodus-cell.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=$BIN ensure

[Install]
WantedBy=multi-user.target kodus-cell.target
EOF
  systemctl daemon-reload
  systemctl enable "$UNIT" >/dev/null 2>&1 || die "systemctl enable $UNIT failed"
  systemctl is-enabled --quiet "$UNIT" || die "$UNIT is not enabled"
  systemctl restart "$UNIT" || die "$UNIT failed (journalctl -u $UNIT)"
  listed || die "docker info does not list $RT"
  log "installed $UNIT (enabled), docker info lists $RT"
}

case "${1:-}" in
  ensure) cmd_ensure ;;
  install) cmd_install ;;
  *) echo "usage: $0 ensure|install" >&2; exit 2 ;;
esac
