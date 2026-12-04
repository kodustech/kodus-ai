#!/bin/sh
# Builds the given Nest apps, one `nest build` process each and in parallel,
# and fails when any of them fails (a bare `a & b & wait` exits 0).
status=0
pids=
for app in "$@"; do
    nest build "$app" &
    pids="$pids $!"
done
for pid in $pids; do
    wait "$pid" || status=1
done
exit $status
