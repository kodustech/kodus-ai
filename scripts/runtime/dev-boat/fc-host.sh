#!/usr/bin/env bash
# The host side of `build-cell-base.sh --backend firecracker`: what a boat host made from a docker-gvisor dev cell base
# needs to run its cell on Firecracker microVMs (docs/runtime/dev-boat.md "Firecracker test pool (M0)"). It runs as root
# ON the throwaway host, pushed by build-cell-base.sh (or by hand: `sudo bash fc-host.sh <command>`). Nothing here is
# read from the network except the packages and, for `kit image`, the kit's OCI image by digest.
#
# Commands:
#   facts                          read only: /dev/kvm (really opened, KVM API version), CPU, cgroup v2 controllers, tun,
#                                  SMT, the cell unit's user, the file system under /var/tmp, free disk, leftovers
#   packages                       install what the cell and this script need (nftables iproute2 procps xfsprogs python3)
#   kit image <ref@sha256:..> <sha256:manifest-digest>
#   kit tar   <file.tgz>      <sha256:manifest-digest>
#                                  put the signed microVM kit in /var/tmp/kodus-fc/kit and check its manifest.json
#                                  against the digest the cell will pin (the cell re-checks every file at start)
#   state <GiB>                    an XFS (reflink=1) state disk: a sparse image on the local disk, mounted through a
#                                  direct-I/O loop device by kodus-fc-state.service, ordered before kodus-cell.service
#   args <data-gb> <host-policy> <kit-digest>
#                                  rewrite CELL_ARGS of every cell.env (and the keys of cell.yaml) for -isolation-backend
#                                  firecracker: drop every flag only docker-gvisor reads, keep the rest (-dev, hub,
#                                  egress, observer), add the microVM ones. One backup per file: <file>.pre-fc
#   check                          read only: what kvm-security-suite.sh needs of the host (tools, XFS reflink, loop
#                                  direct I/O) and that no machine traces are left
#   preflight                      `cell preflight` with the rewritten flags; fails unless its `microvm` row is ok
#   unmount                        stop kodus-fc-state.service (unmount, detach the loop) before a snapshot
# Prints no secret: flag names only, never their values.
set -euo pipefail

DIR=/var/tmp/kodus-fc
KIT=$DIR/kit
IMG=$DIR/state.img
MNT=/mnt/kfc
STATE=$MNT/state
CELL_ENV_GLOB="/etc/kodus/cell/cell.env /opt/kodus-cell/releases/*/cell.env"
CELL_YAML=/etc/kodus/cell/cell.yaml
CELL_BIN=/opt/kodus-cell/current/bin/cell
UNIT=kodus-fc-state.service

log() { printf '[fc-host] %s\n' "$*"; }
die() { printf '[fc-host] error: %s\n' "$*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || die "run as root"

cmd=${1:-}
shift || true

# ---------------------------------------------------------------------------------------------------------------
cmd_facts() {
  local rc=0
  log "kernel $(uname -r), cpu: $(grep -m1 'model name' /proc/cpuinfo | cut -d: -f2- | sed 's/^ //')"
  if grep -q -m1 -w -E 'svm|vmx' /proc/cpuinfo; then log "cpu virtualization flag: $(grep -m1 -o -w -E 'svm|vmx' /proc/cpuinfo)"; else log "FAIL: no svm/vmx flag in /proc/cpuinfo"; rc=1; fi
  if [ -c /dev/kvm ]; then
    log "/dev/kvm: $(stat -c '%U:%G %a' /dev/kvm)"
    # KVM_GET_API_VERSION must answer 12: the file really opens read-write and the ioctl works (not only that it exists).
    local v
    v=$(python3 -c 'import fcntl,os;fd=os.open("/dev/kvm",os.O_RDWR);print(fcntl.ioctl(fd,0xAE00))' 2>&1 || true)
    if [ "$v" = 12 ]; then log "/dev/kvm opens read-write, KVM API version 12"; else log "FAIL: /dev/kvm does not answer KVM_GET_API_VERSION=12 (got: $v)"; rc=1; fi
  else
    log "FAIL: no /dev/kvm (this boat host has no nested virtualization: use a 'large' sandbox)"; rc=1
  fi
  for m in kvm_amd kvm_intel; do [ -d "/sys/module/$m" ] && log "module $m loaded"; done
  if [ -c /dev/net/tun ]; then log "/dev/net/tun present"; else modprobe tun 2>/dev/null && [ -c /dev/net/tun ] && log "loaded tun" || { log "FAIL: no /dev/net/tun"; rc=1; }; fi
  if [ -r /sys/fs/cgroup/cgroup.controllers ]; then
    local c; c=$(cat /sys/fs/cgroup/cgroup.controllers)
    for w in memory cpu pids; do case " $c " in *" $w "*) ;; *) log "FAIL: cgroup v2 root has no $w controller (have: $c)"; rc=1 ;; esac; done
    log "cgroup v2 controllers: $c"
  else log "FAIL: no cgroup v2 at /sys/fs/cgroup"; rc=1; fi
  [ -r /sys/devices/system/cpu/smt/active ] && log "SMT active: $(cat /sys/devices/system/cpu/smt/active) (host-policy shared refuses SMT; dev pools run -host-policy dedicated)"
  # The jailer needs root: the cell's unit must run as root (it then needs no kvm group).
  local u g
  u=$(systemctl show kodus-cell.service -p User --value 2>/dev/null || true)
  g=$(systemctl show kodus-cell.service -p SupplementaryGroups --value 2>/dev/null || true)
  if systemctl cat kodus-cell.service >/dev/null 2>&1; then
    case "${u:-root}" in root|0) log "kodus-cell.service runs as root (no kvm group needed); supplementary groups: ${g:-none}" ;; *) log "FAIL: kodus-cell.service runs as $u: the jailer needs root"; rc=1 ;; esac
  else log "FAIL: no kodus-cell.service on this host (not a cell host)"; rc=1; fi
  local fs; fs=$(findmnt -n -o FSTYPE -T /var/tmp || true)
  case "$fs" in ext4|xfs|btrfs) log "/var/tmp is on $fs (local disk: ok for the state image and the kit)" ;; *) log "FAIL: /var/tmp is on '$fs', need a local ext4, xfs or btrfs disk (a loop file on FUSE does not work)"; rc=1 ;; esac
  log "free on /var/tmp: $(df -BG --output=avail /var/tmp | tail -1 | tr -d ' ')"
  log "machine traces left: $(left)"
  return $rc
}

# Same count as kvm-security-suite.sh's left(): VMMs, kfc-* cgroups, kft*/kfb* links, kfn* network namespaces.
left() {
  local n=0
  n=$((n + $(pgrep -c -x firecracker || true)))
  n=$((n + $(find /sys/fs/cgroup/kodus-microvm -maxdepth 1 -name 'kfc-*' 2>/dev/null | wc -l)))
  n=$((n + $(ip -o link show 2>/dev/null | grep -c -E ': (kft|kfb)' || true)))
  n=$((n + $(ip netns list 2>/dev/null | grep -c '^kfn' || true)))
  echo "$n"
}

cmd_packages() {
  local need=() b
  for b in "nft nftables" "ip iproute2" "sysctl procps" "mkfs.xfs xfsprogs" "python3 python3" "losetup mount"; do
    set -- $b
    command -v "$1" >/dev/null || need+=("$2")
  done
  if [ ${#need[@]} -eq 0 ]; then log "packages: nothing to install"; return 0; fi
  log "installing: ${need[*]}"
  DEBIAN_FRONTEND=noninteractive apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends "${need[@]}"
}

digest_ok() { [[ "$1" =~ ^sha256:[0-9a-f]{64}$ ]] || die "not a sha256 digest: $1"; }

verify_kit_manifest() { # digest
  local want=$1 got
  [ -s "$KIT/manifest.json" ] || die "no $KIT/manifest.json"
  got="sha256:$(sha256sum "$KIT/manifest.json" | cut -d' ' -f1)"
  [ "$got" = "$want" ] || die "kit manifest.json is $got, the pinned digest is $want"
  [ -r "$KIT/DIGEST" ] && [ "$(tr -d '[:space:]' <"$KIT/DIGEST")" != "$want" ] && log "note: the artifact's DIGEST file differs from the pinned digest; the pinned one wins"
  log "kit manifest.json matches the pinned digest $want"
}

cmd_kit() {
  local mode=${1:-} src=${2:-} want=${3:-}
  digest_ok "$want"
  rm -rf "$KIT" "$KIT.new"
  mkdir -p "$DIR" "$KIT.new"
  case "$mode" in
    image)
      [[ "$src" =~ ^[a-z0-9./_-]+(:[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$ ]] || die "the kit image must be pinned by digest: <ref>@sha256:<hex>"
      command -v docker >/dev/null || die "no docker on this host"
      local cid
      cid=$(docker create "$src" /none)
      docker cp "$cid:/kit/." "$KIT.new"
      docker rm "$cid" >/dev/null
      docker image rm "$src" >/dev/null 2>&1 || true
      ;;
    tar)
      [ -s "$src" ] || die "no such file: $src"
      tar -xzf "$src" -C "$KIT.new"
      rm -f "$src"
      ;;
    *) die "kit: image or tar" ;;
  esac
  mv "$KIT.new" "$KIT"
  chown -R root:root "$KIT"
  chmod -R go-w "$KIT"
  verify_kit_manifest "$want"
  [ -x "$KIT/bin/firecracker" ] && [ -x "$KIT/bin/jailer" ] || die "the kit has no bin/firecracker and bin/jailer"
  log "kit installed in $KIT: $(du -sh "$KIT" | cut -f1)"
}

cmd_state() {
  local gb=${1:-}
  [[ "$gb" =~ ^[0-9]+$ ]] && [ "$gb" -ge 20 ] || die "state <GiB>: a number of at least 20"
  systemctl cat kodus-cell.service >/dev/null 2>&1 || die "no kodus-cell.service to order the state disk before"
  mkdir -p "$DIR" "$MNT"
  if [ ! -e "$IMG" ]; then
    local avail; avail=$(df -BG --output=avail /var/tmp | tail -1 | tr -dc 0-9)
    [ "$avail" -ge 12 ] || die "less than 12 GiB free on /var/tmp"
    [ "$avail" -ge "$gb" ] || log "WARNING: ${avail} GiB free on /var/tmp, the sparse state image is $gb GiB: a Run that fills it hits ENOSPC"
    truncate -s "${gb}G" "$IMG"
    mkfs.xfs -q -m reflink=1 -f "$IMG"
    log "made $IMG (sparse, $gb GiB, XFS reflink=1)"
  else log "$IMG exists, kept"; fi
  cat >/usr/local/sbin/kodus-fc-state <<'MOUNT'
#!/bin/sh
# Mounts the Firecracker state image through a direct-I/O loop device: without direct I/O every VMM disk write is
# cached twice in the VMM's own memory cgroup, which OOM-kills it mid-write (firecracker.Missing refuses such a mount).
set -eu
IMG=/var/tmp/kodus-fc/state.img
MNT=/mnt/kfc
mkdir -p "$MNT"
mountpoint -q "$MNT" && exit 0
dev=$(losetup -j "$IMG" -O NAME -n | head -n 1)
[ -n "$dev" ] || dev=$(losetup --direct-io=on -f --show "$IMG")
losetup --direct-io=on "$dev" 2>/dev/null || true
[ "$(cat "/sys/block/${dev#/dev/}/loop/dio")" = 1 ] || { echo "no direct I/O on $dev" >&2; exit 1; }
mount -t xfs "$dev" "$MNT"
mkdir -p "$MNT/state"
chmod 700 "$MNT/state"
MOUNT
  chmod 0755 /usr/local/sbin/kodus-fc-state
  cat >/etc/systemd/system/$UNIT <<UNITFILE
[Unit]
Description=Kody Runtime Firecracker state disk (XFS reflink on a direct-I/O loop)
After=local-fs.target
Before=kodus-cell.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/kodus-fc-state
ExecStop=/bin/sh -c 'umount $MNT; for d in \$(losetup -j $IMG -O NAME -n); do losetup -d \$d; done'

[Install]
WantedBy=multi-user.target
UNITFILE
  mkdir -p /etc/systemd/system/kodus-cell.service.d
  cat >/etc/systemd/system/kodus-cell.service.d/10-fc-state.conf <<DROPIN
[Unit]
Requires=$UNIT
After=$UNIT
DROPIN
  systemctl daemon-reload
  systemctl enable "$UNIT" >/dev/null 2>&1
  systemctl restart "$UNIT"
  mountpoint -q "$MNT" || die "$MNT is not mounted"
  log "state disk mounted: $(findmnt -n -o FSTYPE,SOURCE "$MNT"), free $(df -BG --output=avail "$MNT" | tail -1 | tr -d ' ')"
}

cmd_unmount() {
  systemctl stop "$UNIT"
  mountpoint -q "$MNT" && die "$MNT is still mounted"
  [ -z "$(losetup -j "$IMG" -O NAME -n)" ] || die "a loop device still holds $IMG"
  sync
  log "state disk unmounted and detached"
}

# CELL_ARGS rewrite -------------------------------------------------------------------------------------------------
# The flags only docker-gvisor (or the dev drivers) reads: the cell refuses one of them, set on the command line or in
# the config file, when it runs the microvm driver (cmd/cell/drivers.go flagOwners; build-cell-base.sh --dry-run checks
# this list against the source). Prefix gvisor-, plus:
GVISOR_ONLY="browser-explore docker-data-root disk-min-free-gb disk-per-run-free-gb disk-outer-path disk-ready-grace sandbox-guest-trace sandbox-memory-mb sandbox-cpus"

cmd_args() {
  local data_gb=${1:-} policy=${2:-} want=${3:-}
  [[ "$data_gb" =~ ^[0-9]+$ ]] || die "args <data-gb> <host-policy> <kit-digest>"
  case "$policy" in shared|dedicated) ;; *) die "host-policy: shared or dedicated" ;; esac
  digest_ok "$want"
  local tmp; tmp=$(mktemp)
  cat >"$tmp" <<'PY'
import os, re, sys

mode, path, gvisor_only = sys.argv[1], sys.argv[2], set(sys.argv[3].split())
adds = sys.argv[4:]
FLAG = re.compile(r'^--?([A-Za-z][A-Za-z0-9-]*)(=.*)?$')
# Ours: replaced, never duplicated, so a second run changes nothing.
MINE = {"isolation-backend", "host-policy"}

def drop(name):
    return name.startswith("gvisor-") or name in gvisor_only or name.startswith("firecracker-") or name in MINE

def backup(p):
    if not os.path.exists(p + ".pre-fc"):
        with open(p) as s, open(p + ".pre-fc", "w") as d:
            d.write(s.read())

if mode == "env":
    lines = open(path).read().split("\n")
    out, seen, removed, final = [], False, [], []
    for line in lines:
        m = re.match(r'^CELL_ARGS="(.*)"\s*$', line)
        if not m:
            out.append(line)
            continue
        seen = True
        keep, skipping = [], False
        for tok in m.group(1).split():
            f = FLAG.match(tok)
            if f:
                skipping = drop(f.group(1))
                if skipping:
                    removed.append(f.group(1))
            if not skipping:
                keep.append(tok)
        keep += adds
        final = [FLAG.match(t).group(1) for t in keep if FLAG.match(t)]
        out.append('CELL_ARGS="' + " ".join(keep) + '"')
    if not seen:
        print("no CELL_ARGS line in " + path, file=sys.stderr)
        sys.exit(1)
    backup(path)
    with open(path, "w") as fh:
        fh.write("\n".join(out))
    print("%s: removed %s" % (path, ", ".join(sorted(set(removed))) or "nothing"))
    print("%s: flags now %s" % (path, " ".join("-" + n for n in final)))
else:
    # cell.yaml: top-level single-line keys that are flag names. A matched key with a block value is refused: edit it by hand.
    lines = open(path).read().split("\n")
    out, removed = [], []
    for i, line in enumerate(lines):
        m = re.match(r'^["\']?([A-Za-z][A-Za-z0-9-]*)["\']?\s*:(.*)$', line)
        if m and drop(m.group(1)):
            rest = m.group(2).strip()
            nxt = lines[i + 1] if i + 1 < len(lines) else ""
            if rest == "" or rest[0] in "|>" or nxt[:1] in " \t-":
                print("%s: key %s has a block value; remove it by hand" % (path, m.group(1)), file=sys.stderr)
                sys.exit(1)
            removed.append(m.group(1))
            continue
        out.append(line)
    if removed:
        backup(path)
        with open(path, "w") as fh:
            fh.write("\n".join(out))
    print("%s: removed keys %s" % (path, ", ".join(removed) or "none"))
PY
  local adds=(-isolation-backend firecracker -host-policy "$policy" -firecracker-kit "$KIT" -firecracker-kit-digest "$want" -firecracker-state-dir "$STATE" -firecracker-data-gb "$data_gb")
  local f n=0
  # shellcheck disable=SC2086 # the glob is meant to expand
  for f in $CELL_ENV_GLOB; do
    [ -f "$f" ] && grep -q '^CELL_ARGS="' "$f" || continue
    python3 -I "$tmp" env "$f" "$GVISOR_ONLY" "${adds[@]}"
    n=$((n + 1))
  done
  [ "$n" -gt 0 ] || die "no cell.env with a CELL_ARGS line"
  [ -f "$CELL_YAML" ] && python3 -I "$tmp" yaml "$CELL_YAML" "$GVISOR_ONLY"
  rm -f "$tmp"
  grep -q '^CELL_ARGS=.*[ "]-dev[ "]' /etc/kodus/cell/cell.env && log "-dev kept in CELL_ARGS" || log "note: no -dev in CELL_ARGS (a pilot base?)"
}

cell_args() { sed -n 's/^CELL_ARGS="\(.*\)"$/\1/p' /etc/kodus/cell/cell.env; }

cmd_check() {
  local rc=0 b
  for b in nft ip sysctl mkfs.xfs losetup python3; do command -v "$b" >/dev/null && log "have $b" || { log "FAIL: no $b"; rc=1; }; done
  mountpoint -q "$MNT" || { log "FAIL: $MNT is not mounted (systemctl start $UNIT)"; return 1; }
  local fsname; fsname=$(stat -f -c %T "$MNT")
  [ "$fsname" = xfs ] && log "state dir on xfs" || { log "FAIL: state dir on $fsname"; rc=1; }
  xfs_info "$MNT" 2>/dev/null | grep -q 'reflink=1' && log "xfs reflink=1" || { command -v xfs_info >/dev/null && { log "FAIL: no reflink=1"; rc=1; } || log "note: xfs_info missing, reflink checked by cell preflight"; }
  local dev; dev=$(findmnt -n -o SOURCE --target "$MNT" || true)
  case "$dev" in /dev/loop*) [ "$(cat "/sys/block/${dev#/dev/}/loop/dio")" = 1 ] && log "$dev direct I/O on" || { log "FAIL: $dev without direct I/O"; rc=1; } ;; esac
  local l; l=$(left)
  [ "$l" = 0 ] && log "no machine traces left" || { log "FAIL: $l machine traces left on the host"; rc=1; }
  return $rc
}

cmd_preflight() {
  local out
  out=$("$CELL_BIN" preflight -config "$CELL_YAML" $(cell_args) 2>&1 || true)
  printf '%s\n' "$out" | tail -40
  # A sealed host fails hub, cell-cert and egress-container by design; the microVM rows are what this checks.
  printf '%s\n' "$out" | grep -q '^driver microvm' || die "preflight did not select the microvm driver (see the first lines above)"
  printf '%s\n' "$out" | grep -E '^ok +microvm ' >/dev/null || die "preflight: the microvm row is not ok"
  if printf '%s\n' "$out" | grep -E '^fail +(kvm|microvm-kit|root|cgroup-v2|binaries|tun|microvm-state-dir|settings) ' >/dev/null; then die "preflight: a microVM prerequisite failed"; fi
  log "preflight: driver microvm, microvm row ok"
}

case "$cmd" in
  facts) cmd_facts ;;
  packages) cmd_packages ;;
  kit) cmd_kit "$@" ;;
  state) cmd_state "$@" ;;
  args) cmd_args "$@" ;;
  check) cmd_check ;;
  preflight) cmd_preflight ;;
  unmount) cmd_unmount ;;
  -h|--help|"") sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; [ -n "$cmd" ] || exit 2 ;;
  *) die "unknown command: $cmd" ;;
esac
