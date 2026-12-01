#!/usr/bin/env bash
# Turns a host made from a dev cell base into a pilot cell base: the cell runs
# WITHOUT -dev. Run it as root on a throwaway boat sandbox created from the dev
# base, then `boat stop` and `boat snapshot` it under a new name. Never run it
# on the dev VM or on a host that runs Runs: the dev pool keeps its own base.
#
# What it changes (idempotent; a second run changes nothing):
#   - removes the leading `-dev` from CELL_ARGS in /etc/kodus/cell/cell.env and
#     in every /opt/kodus-cell/releases/*/cell.env (rollback keeps it off too).
#   - turns the build state ON: adds `-gvisor-build-state` and
#     `-gvisor-build-state-views-dir /var/tmp/kodus-cell-views` to the same
#     CELL_ARGS lines unless cell.env or cell.yaml already sets them
#     (docs/runtime/build-cache.md section 1, knobs.md rows 1 and 2). The work
#     dir is on a lazily restored FUSE disk on boat, which takes no overlay
#     upper layer, so each build's view goes to the host's local disk; the
#     script refuses a views dir on FUSE or one that cannot hold an overlay.
#
# `--build-state-only` does just the build-state step and leaves -dev alone:
# the way to give a DEV cell base (made from the same host installer) the
# same flags. Check the result with scripts/runtime/dev-boat/cell-flags-check.sh.
#
# What it needs no change for: outside -dev the cell requires a cell-local CA
# (-local-ca, roots.go) so the enforcers' control certificates are signed by a
# CA that shares no key with the hub CA. cell-host.sh already does it: cell.yaml
# holds tls.localCa, and `fleet-finish` (kodus-cell-enroll.service, at first
# boot) runs write_local_pki, which makes /etc/kodus/cell/local-ca.{pem,key} on
# the host and signs the egress, injector and observer leaves (CN kodus-egress,
# kodus-injector, kodus-observer; SAN DNS name + 127.0.0.1) with it. The agent
# verifies them with localCa only. The image holds no CA, key or token.
#
# Checks (no secret is printed): the host is sealed (no identity or local PKI),
# user namespaces work, and no -dev is left. Pass --preflight to also run the
# cell's preflight with a throwaway fake hub identity and local PKI, removed
# again before the script ends (the hub, egress-container checks fail by design
# on a sealed host: they need an enrollment).
set -euo pipefail

E=/etc/kodus/cell
VIEWS=/var/tmp/kodus-cell-views
PREFLIGHT=0
STATE_ONLY=0
case "${1:-}" in
    --preflight) PREFLIGHT=1 ;;
    --build-state-only) STATE_ONLY=1 ;;
    "") ;;
    *) echo "usage: pilot-base.sh [--preflight | --build-state-only]" >&2; exit 2 ;;
esac
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
[ -s "$E/cell.env" ] || { echo "no $E/cell.env: not a cell host" >&2; exit 1; }
[ ! -e "$E/identity/cert.pem" ] || { echo "$E/identity exists: this host is enrolled, refusing (seal it first)" >&2; exit 1; }

# A flag is "set" when CELL_ARGS or cell.yaml names it (cell.yaml keys are the flag names).
has_flag() { # file flag
    grep -qE "^CELL_ARGS=.*[ \"]-$2([ =\"]|\$)" "$1" || grep -qE "^[[:space:]]*\"?$2\"?[[:space:]]*:" "$E/cell.yaml"
}
add_args() { # file args...
    local f=$1
    shift
    grep -q '^CELL_ARGS="' "$f" || { echo "$f has no CELL_ARGS line" >&2; exit 1; }
    sed -i "/^CELL_ARGS=\"/s|\"\$| $*\"|" "$f"
}
ensure_build_state() {
    local fstype f t
    mkdir -p "$VIEWS"
    chmod 700 "$VIEWS"
    fstype=$(findmnt -n -o FSTYPE -T "$VIEWS" || true)
    case "$fstype" in
        ext4|xfs|btrfs) ;;
        *) echo "$VIEWS is on '$fstype': need a local ext4, xfs or btrfs disk, not FUSE" >&2; exit 1 ;;
    esac
    # An overlay with its upper layer here must mount (what a PR build does).
    t="$VIEWS/.probe.$$"
    mkdir -p "$t/l" "$t/u" "$t/w" "$t/m"
    if ! mount -t overlay overlay -o "lowerdir=$t/l,upperdir=$t/u,workdir=$t/w" "$t/m"; then
        rm -rf "$t"
        echo "$VIEWS cannot take an overlay upper layer" >&2
        exit 1
    fi
    umount "$t/m"
    rm -rf "$t"
    for f in "$E/cell.env" /opt/kodus-cell/releases/*/cell.env; do
        [ -f "$f" ] || continue
        has_flag "$f" gvisor-build-state || add_args "$f" -gvisor-build-state
        has_flag "$f" gvisor-build-state-views-dir || add_args "$f" -gvisor-build-state-views-dir "$VIEWS"
    done
    if ! { has_flag "$E/cell.env" gvisor-build-state && has_flag "$E/cell.env" gvisor-build-state-views-dir; }; then
        echo "build state flags are not set after the edit" >&2
        exit 1
    fi
    echo "ok: -gvisor-build-state on, views dir $VIEWS ($fstype, overlay upper works)"
}
if [ "$STATE_ONLY" = 1 ]; then
    ensure_build_state
    echo "Now boat stop/snapshot as in pilot-runbook.md section 10 step 4"
    exit 0
fi

strip_dev() { sed -i '/^CELL_ARGS="/s/^CELL_ARGS="-dev /CELL_ARGS="/' "$1"; }
strip_dev "$E/cell.env"
for f in /opt/kodus-cell/releases/*/cell.env; do [ ! -f "$f" ] || strip_dev "$f"; done

if grep -qE '^CELL_ARGS=.*(^|[ "])-dev( |")' "$E/cell.env" /opt/kodus-cell/releases/*/cell.env 2>/dev/null; then
    echo "-dev is still in a cell.env" >&2; exit 1
fi
unshare -Urn true || { echo "user namespaces do not work on this host" >&2; exit 1; }
grep -q '^  localCa: ' "$E/cell.yaml" || { echo "cell.yaml has no tls.localCa" >&2; exit 1; }
echo "ok: CELL_ARGS without -dev, user namespaces work, tls.localCa set"
ensure_build_state

if [ "$PREFLIGHT" = 1 ]; then
    umask 077
    mkdir -p "$E/identity"
    pk() { openssl ecparam -name prime256v1 -genkey -noout | openssl pkcs8 -topk8 -nocrypt -out "$1"; }
    pk "$E/identity/hubca.key"
    openssl req -x509 -new -key "$E/identity/hubca.key" -sha256 -days 2 -subj "/CN=fake hub" \
        -addext basicConstraints=critical,CA:TRUE -addext keyUsage=critical,keyCertSign -out "$E/identity/ca.pem"
    cp "$E/identity/ca.pem" "$E/identity/issuer.pem"
    pk "$E/identity/key.pem"
    openssl req -new -key "$E/identity/key.pem" -subj "/CN=cell-preflight" -out "$E/identity/c.csr"
    openssl x509 -req -in "$E/identity/c.csr" -CA "$E/identity/ca.pem" -CAkey "$E/identity/hubca.key" \
        -CAcreateserial -days 2 -out "$E/identity/cert.pem" 2>/dev/null
    rm -f "$E/identity/c.csr" "$E/identity"/*.srl
    # cell-host.sh's own PKI functions (pki_key .. write_local_pki).
    sed -n '/^pki_key()/,/^cell_id_of/p' /opt/kodus-cell/host/cell-host.sh | sed '$d' >"$E/.pki.sh"
    ETC=$E BUNDLE= OPENBAO_ADDR= CELL_ID=cell-preflight bash -c ". $E/.pki.sh; write_local_pki"
    rm -f "$E/.pki.sh"
    systemctl reload docker || true # fleet-finish does the same: boat restores dockerd before runsc is registered
    args=$(sed -n 's/^CELL_ARGS="\(.*\)"$/\1/p' "$E/cell.env")
    # shellcheck disable=SC2086
    /opt/kodus-cell/current/bin/cell preflight -config "$E/cell.yaml" $args -network || true
    # Back to sealed (what cell-host.sh seal removes).
    rm -rf "$E/identity" "$E/egress" "$E/injector" "$E/observer-server"
    rm -f "$E"/local-ca.* "$E"/observer-client-* "$E"/policy.*.pem "$E/trust.pem" "$E/fleet-hub-url" "$E/fleet-ready"
fi
echo "Sealed pilot base ready: boat stop <id>; boat snapshot <id> <name>; boat delete --yes <id>"
