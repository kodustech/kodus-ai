#!/usr/bin/env bash
# Host side of "the cell host can run -gvisor-claim-limits required with the cgroupfs backend" for a dev cell base on
# boat (root on the host). Pushed and run by build-cell-base.sh --claim-limits required; not used by the cell.
#
# What the cell needs (self-hosted.md "claim-limits-*" rows; preflight refuses without them) and does not make itself:
#   1. Docker on cgroup v2 with the cgroupfs cgroup driver (exec-opts native.cgroupdriver=cgroupfs), rootful.
#   2. runsc registered with --oci-seccomp (the cell checks it even when the workloads run on runc).
#   3. an empty cgroup directory below /sys/fs/cgroup with cpu, memory and pids delegated, owned by root, not writable
#      by others. cgroups are not stored on disk: a boot unit makes it again before the cell starts.
#
#   ensure   patch /etc/docker/daemon.json (1, 2) when it differs, restart Docker if its running cgroup driver is not
#            cgroupfs, make and delegate the root (3). Idempotent; the boot action. Exit 1 when a part is not in place.
#   install  write /usr/local/sbin/kodus-claim-limits-ensure and kodus-claim-limits.service, enable it, run ensure once.
#   check    read only: print each part and exit 1 when one is missing.
set -euo pipefail

ROOT=/sys/fs/cgroup/kodus-claims
CONF=/etc/docker/daemon.json
UNIT=kodus-claim-limits.service
BIN=/usr/local/sbin/kodus-claim-limits-ensure

log() { printf 'claim-limits-ensure: %s\n' "$*" >&2; }
die() { log "FAIL: $*"; exit 1; }
[ "$(id -u)" = 0 ] || die "run as root"

driver() { docker info --format '{{.CgroupDriver}} {{.CgroupVersion}}' 2>/dev/null; }

patch_daemon() {
  [ -s "$CONF" ] || die "$CONF is missing: runsc is not registered"
  python3 - "$CONF" <<'PY' || die "could not patch $CONF"
import json, os, sys
path = sys.argv[1]
conf = json.load(open(path))
changed = False
opts = [o for o in conf.get("exec-opts", []) if not o.startswith("native.cgroupdriver=")]
opts.append("native.cgroupdriver=cgroupfs")
if opts != conf.get("exec-opts"):
    conf["exec-opts"], changed = opts, True
rt = conf.get("runtimes", {}).get("runsc")
if rt is None:
    sys.exit("daemon.json declares no runsc runtime")
args = list(rt.get("runtimeArgs", []))
if "--oci-seccomp" not in args and "--oci-seccomp=true" not in args:
    args.append("--oci-seccomp")
    rt["runtimeArgs"], changed = args, True
if changed:
    tmp = path + ".new"
    with open(tmp, "w") as f:
        json.dump(conf, f, indent=2)
    os.replace(tmp, path)
    print("patched")
PY
}

make_root() {
  [ "$(stat -f -c %T /sys/fs/cgroup)" = cgroup2fs ] || die "/sys/fs/cgroup is not cgroup v2"
  local want="cpu memory pids" c
  for c in $want; do
    grep -qw "$c" /sys/fs/cgroup/cgroup.controllers || die "controller $c is not available on the host"
  done
  echo "+cpu +memory +pids" >/sys/fs/cgroup/cgroup.subtree_control 2>/dev/null || true
  for c in $want; do
    grep -qw "$c" /sys/fs/cgroup/cgroup.subtree_control || die "controller $c is not delegated from the root cgroup"
  done
  [ -d "$ROOT" ] || mkdir -m 0755 "$ROOT"
  [ -z "$(tr -d '[:space:]' <"$ROOT/cgroup.procs")" ] || die "$ROOT holds processes"
  echo "+cpu +memory +pids" >"$ROOT/cgroup.subtree_control" 2>/dev/null || true
}

cmd_check() {
  local bad=0 c info
  if [ "$(driver)" = "cgroupfs 2" ]; then log "docker: cgroupfs, cgroup v2"; else log "docker: '$(driver)', want 'cgroupfs 2'"; bad=1; fi
  info=$(docker info --format '{{json (index .Runtimes "runsc")}}' 2>/dev/null || true)
  case "$info" in *--oci-seccomp*) log "runsc: --oci-seccomp set" ;; *) log "runsc: no --oci-seccomp ($info)"; bad=1 ;; esac
  for c in cpu memory pids; do
    if [ -d "$ROOT" ] && grep -qw "$c" "$ROOT/cgroup.controllers" && grep -qw "$c" "$ROOT/cgroup.subtree_control"; then :; else
      log "$ROOT: $c is not delegated"; bad=1
    fi
  done
  [ "$bad" = 0 ] && log "$ROOT: cpu memory pids delegated"
  return "$bad"
}

cmd_ensure() {
  local n=0
  command -v python3 >/dev/null || die "python3 is missing"
  patch_daemon
  until docker info >/dev/null 2>&1; do
    n=$((n + 1)); [ "$n" -le 30 ] || die "the Docker daemon does not answer"; sleep 1
  done
  if [ "$(driver)" != "cgroupfs 2" ] || ! docker info --format '{{json (index .Runtimes "runsc")}}' | grep -q -- --oci-seccomp; then
    log "Docker runs with '$(driver)' or a runsc without --oci-seccomp: restart it (running containers stop)"
    systemctl restart docker
    n=0
    until [ "$(driver)" = "cgroupfs 2" ]; do
      n=$((n + 1)); [ "$n" -le 30 ] || die "docker info says '$(driver)' after the restart"; sleep 1
    done
  fi
  make_root
  cmd_check || die "a part is still missing"
}

cmd_install() {
  install -m 0755 -o root -g root "$0" "$BIN"
  cat >"/etc/systemd/system/$UNIT" <<UNITEOF
# Dev cell base (build-cell-base.sh --claim-limits): the cgroup root and Docker settings -gvisor-claim-limits needs.
[Unit]
Description=Kodus cell claim limits root and Docker cgroup settings
After=docker.service kodus-docker-runtimes.service
Requires=docker.service
Before=kodus-cell-enroll.service kodus-cell.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=$BIN ensure

[Install]
WantedBy=multi-user.target kodus-cell.target
UNITEOF
  systemctl daemon-reload
  systemctl enable "$UNIT" >/dev/null 2>&1 || die "systemctl enable $UNIT failed"
  systemctl is-enabled --quiet "$UNIT" || die "$UNIT is not enabled"
  systemctl restart "$UNIT" || die "$UNIT failed (journalctl -u $UNIT)"
  cmd_check || die "a part is still missing after install"
}

case "${1:-}" in
  ensure) cmd_ensure ;;
  install) cmd_install ;;
  check) cmd_check ;;
  *) die "usage: claim-limits-ensure.sh ensure|install|check" ;;
esac
