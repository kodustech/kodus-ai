#!/usr/bin/env bash
# Turns a host made from a dev cell base into a pilot cell base: the cell runs
# WITHOUT -dev. Run it as root on a throwaway boat sandbox created from the dev
# base, then `boat stop` and `boat snapshot` it under a new name. Never run it
# on the dev VM or on a host that runs Runs: the dev pool keeps its own base.
#
# What it changes (idempotent; a second run changes nothing):
#   - removes the leading `-dev` from CELL_ARGS in /etc/kodus/cell/cell.env and
#     in every /opt/kodus-cell/releases/*/cell.env (rollback keeps it off too).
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
PREFLIGHT=0
[ "${1:-}" = --preflight ] && PREFLIGHT=1
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
[ -s "$E/cell.env" ] || { echo "no $E/cell.env: not a cell host" >&2; exit 1; }
[ ! -e "$E/identity/cert.pem" ] || { echo "$E/identity exists: this host is enrolled, refusing (seal it first)" >&2; exit 1; }

strip_dev() { sed -i '/^CELL_ARGS="/s/^CELL_ARGS="-dev /CELL_ARGS="/' "$1"; }
strip_dev "$E/cell.env"
for f in /opt/kodus-cell/releases/*/cell.env; do [ ! -f "$f" ] || strip_dev "$f"; done

if grep -qE '^CELL_ARGS=.*(^|[ "])-dev( |")' "$E/cell.env" /opt/kodus-cell/releases/*/cell.env 2>/dev/null; then
    echo "-dev is still in a cell.env" >&2; exit 1
fi
unshare -Urn true || { echo "user namespaces do not work on this host" >&2; exit 1; }
grep -q '^  localCa: ' "$E/cell.yaml" || { echo "cell.yaml has no tls.localCa" >&2; exit 1; }
echo "ok: CELL_ARGS without -dev, user namespaces work, tls.localCa set"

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
