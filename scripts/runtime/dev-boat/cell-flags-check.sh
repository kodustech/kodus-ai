#!/usr/bin/env bash
# Read-only: prints the flags a boat cell host really runs with and whether its
# builds used the build state. Nothing is changed and no secret is printed.
#
#   cell-flags-check.sh <ssh-target> [log-lines]
#
# <ssh-target> is whatever `ssh` takes (user@host or a Host alias); log-lines
# (default 20000) is how far back in the kodus-cell journal to look.
#
# What it prints (all on the host, through one ssh session):
#   1. the unit's state and the flags of the RUNNING process (/proc cmdline);
#   2. the CELL_ARGS line of /etc/kodus/cell/cell.env and the ExecStart lines
#      of `systemctl cat kodus-cell` (drop-ins included);
#   3. the key names of /etc/kodus/cell/cell.yaml (values only for the allowlist);
#   4. from the journal: `build.state.store` (view mode, views dir),
#      `build.cache.input mode=` counts and the last few, `build.state.fallback`.
#
# Flag values are printed only for the allowlist FLAGS_SHOWN below; any other
# flag prints as `-name=<hidden>`. Environment= lines, env values and the
# journal's other content are never printed.
#
# Expected on a base with the build state on: `-gvisor-build-state` and
# `-gvisor-build-state-views-dir /var/tmp/kodus-cell-views` in the running
# flags; `build.state.store ... view=overlay views=/var/tmp/...`; and, after a
# default-branch setup, `build.cache.input mode=state_seed`, then PR builds
# with `mode=state` (see docs/runtime/build-cache.md and dev-boat.md "Check the
# cell flags").
set -euo pipefail

target=${1:-}
lines=${2:-20000}
if [ -z "$target" ] || [ "$target" = -h ] || [ "$target" = --help ]; then
    sed -n '2,/^set -/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'
    [ -n "$target" ] && exit 0
    exit 2
fi
case "$target" in -*) echo "bad ssh target: $target" >&2; exit 2 ;; esac
case "$lines" in '' | *[!0-9]*) echo "log-lines must be a number" >&2; exit 2 ;; esac

# Non-secret flags whose value may be shown.
FLAGS_SHOWN="dev gvisor-build-state gvisor-build-state-views-dir gvisor-build-state-keep gvisor-build-state-min-free-gb \
gvisor-mem-limit gvisor-mem-max gvisor-mem-ready gvisor-claim-limits gvisor-warm-fork-reset gvisor-max-builds \
gvisor-claim-builds gvisor-cpus-max gvisor-image-transfer gvisor-golden-data disk-min-free-gb preview sandbox-pool \
egress-control workdir state-dir config"

# shellcheck disable=SC2029 # the variables are meant to expand locally
ssh -o BatchMode=yes -o ConnectTimeout=15 -- "$target" "SHOWN='$FLAGS_SHOWN' LINES_BACK=$lines bash -s" <<'REMOTE'
set -u
S=""
[ "$(id -u)" = 0 ] || S="sudo -n"

# Reads flag text on stdin, prints each flag on its own line, value only if allowlisted.
filter() {
    tr -s ' ' '\n' | awk -v shown=" $SHOWN " '
        function emit(name, val,   key) {
            key = " " name " "
            if (index(shown, key)) print "  -" name (val == "" ? "" : " " val)
            else print "  -" name "=<hidden>"
        }
        {
            t = $0; gsub(/^"|"$/, "", t)
            if (t ~ /^-/) {
                if (pend != "") emit(pend, "")
                sub(/^--?/, "", t)
                if (t ~ /=/) { n = t; sub(/=.*/, "", n); v = t; sub(/^[^=]*=/, "", v); emit(n, v); pend = "" }
                else pend = t
            } else if (pend != "") { emit(pend, t); pend = "" }
        }
        END { if (pend != "") emit(pend, "") }'
}

echo "== unit"
systemctl show kodus-cell -p ActiveState -p SubState -p ExecMainStartTimestamp 2>&1 | sed 's/^/  /'

echo "== running process flags (/proc cmdline)"
pid=$(systemctl show kodus-cell -p MainPID --value 2>/dev/null || echo 0)
if [ "${pid:-0}" -gt 0 ] && [ -r "/proc/$pid/cmdline" ]; then
    tr '\0' ' ' <"/proc/$pid/cmdline" | filter
else
    echo "  no running kodus-cell process"
fi

echo "== /etc/kodus/cell/cell.env CELL_ARGS"
$S sed -n 's/^CELL_ARGS=//p' /etc/kodus/cell/cell.env 2>&1 | filter

echo "== systemctl cat kodus-cell (file names and ExecStart flags only)"
unit=$(systemctl cat kodus-cell 2>&1 || true)
printf '%s\n' "$unit" | grep -E '^# /|^(TimeoutStartSec|EnvironmentFile)=' | sed 's/^/  /'
printf '%s\n' "$unit" | sed -n 's/^ExecStart=//p' | filter

echo "== /etc/kodus/cell/cell.yaml (keys; values only for allowlisted flag keys)"
$S cat /etc/kodus/cell/cell.yaml 2>&1 | awk -v shown=" $SHOWN " '
    /^[[:space:]]*#/ || /^[[:space:]]*-/ || /^[[:space:]]*$/ { next }
    match($0, /^[[:space:]]*[A-Za-z0-9_.-]+:/) {
        k = substr($0, RSTART, RLENGTH); n = RLENGTH
        v = substr($0, n + 1); sub(/^[[:space:]]+/, "", v)
        ind = match($0, /[^ ]/) - 1
        gsub(/[[:space:]:]/, "", k)
        if (ind == 0) top = k
        if (ind == 0 && v == "") { print "  " k ":"; next }
        if (index(shown, " " k " ") && ind == 0) print "  " k ": " v
        else print "  " (ind ? top "." : "") k ": <hidden>"
    }'

echo "== journal (last $LINES_BACK lines of kodus-cell)"
log=$($S journalctl -u kodus-cell --no-pager -o short-iso -n "$LINES_BACK" 2>&1 || true)
echo "  build.state.store:"
printf '%s\n' "$log" | grep 'build.state.store' | tail -n 2 | grep -oE '^[^ ]+|view=[^ ]+|views=[^ ]*|root=[^ ]+' | paste -sd' ' - | sed 's/^/    /'
echo "  build.cache.input mode counts:"
printf '%s\n' "$log" | grep 'build.cache.input' | grep -oE 'mode="?[a-z_]+' | tr -d '"' | sort | uniq -c | sed 's/^/    /'
echo "  last 5 build.cache.input:"
printf '%s\n' "$log" | grep 'build.cache.input' | tail -n 5 | while IFS= read -r l; do
    printf '    %s\n' "$(printf '%s\n' "$l" | grep -oE '^[^ ]+|mode="?[a-z_]+|service="?[A-Za-z0-9_.-]+|stateEvictedAt=[^ ]+' | tr -d '"' | paste -sd' ' -)"
done
echo "  build.state.fallback count: $(printf '%s\n' "$log" | grep -c 'build.state.fallback' || true)"
REMOTE
