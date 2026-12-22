#!/usr/bin/env bash
# Brings ONE shape of the pull request's preview up (or reconciles it) and
# prints its public URL. The preview workflow calls this once per wanted
# profile; a profile the PR no longer wants is torn down with
#   $RUNO destroy --branch "$HEAD_REF" --profile <name>
#
#   usage: up-profile.sh <cloud|self-hosted> <branch>
#   env:   RUNO (the runo command), RUNO_SERVER, RUNO_TOKEN
#   out:   the URL on stdout (last line); everything else on stderr
set -euo pipefail

PROFILE="${1:?usage: up-profile.sh <cloud|self-hosted> <branch>}"
HEAD_REF="${2:?usage: up-profile.sh <cloud|self-hosted> <branch>}"
: "${RUNO:?RUNO is not set (e.g. 'bun /path/to/runo/bin/runo.ts')}"

case "$PROFILE" in
    cloud)
        RECIPE=.kodus/workspace.preview.yaml
        BILLING_OVERLAY="-f docker-compose.billing.yml"
        OVERLAY=docker-compose.preview.cloud.yml
        # billing runs from its own repository; MCP's health is the other optional probe
        READY="curl -fsS http://127.0.0.1:3101/health >/dev/null && curl -fsS http://127.0.0.1:3992/health/ready >/dev/null"
        ;;
    self-hosted)
        RECIPE=.kodus/workspace.preview.selfhosted.yaml
        BILLING_OVERLAY=""
        OVERLAY=docker-compose.preview.selfhosted.yml
        READY="curl -fsS http://127.0.0.1:3101/health >/dev/null"
        ;;
    *) echo "unknown profile: $PROFILE (cloud | self-hosted)" >&2; exit 2 ;;
esac

# runo's own flags go BEFORE `--`; everything after it is the remote command
runo() {
    local own=()
    while [ $# -gt 0 ] && [ "$1" != "--" ]; do own+=("$1"); shift; done
    $RUNO "${own[@]}" --branch "$HEAD_REF" --profile "$PROFILE" "$@"
}
compose="docker compose -f docker-compose.dev.yml $BILLING_OVERLAY -f docker-compose.preview.yml -f $OVERLAY --profile mcp"
# `runo exec` carries no RUNO_* values, and compose refuses to read the files
# without them (RUNO_URL_WEBHOOKS is required). A build never uses them, so
# placeholders are enough there; services must not be (re)created this way.
compose_build="RUNO_PUBLIC_URL=build RUNO_PUBLIC_HOST=build RUNO_URL_WEBHOOKS=build $compose build"

{
    echo "::group::preview [$PROFILE] up"
    # --branch: the checkout is a detached HEAD, so runo cannot read the
    # branch from git itself. --profile makes this env distinct from the
    # other shape of the same branch (see runo's README, "Profiles").
    # A VM holding an unparseable compose file wedges: `up` validates the
    # compose files that are ON the machine, and only a later `push` syncs
    # this commit onto it, so every deploy dies in that validation and the
    # commit that repairs the file never lands. `push` alone cannot break the
    # cycle either — it resolves the env through runo's registry, which lives
    # in RUNO_HOME and is empty on a fresh runner. Only `up` adopts a running
    # instance by its AWS tags, and it registers the adoption BEFORE
    # reconciling, so even a failed `up` leaves an entry `push` can resolve.
    # Both repairs are best-effort: a first deploy has nothing to adopt.
    runo up --here --recipe "$RECIPE" || true
    runo push --recipe "$RECIPE" || true

    # A reused preview VM can retain this fixed-name container from an older
    # Compose project. Compose then cannot create the current profile's MCP
    # service even though every other service reconciles. This VM belongs to
    # this branch/profile; let the next up recreate only the MCP container.
    runo exec -- "docker rm -f kodus-mcp-manager >/dev/null 2>&1 || true" || true

    runo up --here --recipe "$RECIPE"
    if [ "$PROFILE" = cloud ]; then
        # The billing context tracks its own repository. Rebuild its pinned
        # local image before restarting, otherwise compose can keep serving
        # the image baked by the previous PR push.
        runo exec -- "$compose_build kodus-service-billing" ||
            echo "::warning::[$PROFILE] kodus-service-billing image rebuild failed — keeping the previous image"
    fi
    # `up` only uploads code when it CREATES the VM; on every later push the
    # environment already exists and the new commit travels with push
    # (compose watch reloads it)
    runo push --restart --recipe "$RECIPE"
    # The web hot-reloads, but api, worker and webhooks run `nest build
    # --watch` with autoRestart off (webpack.config.js): the bundle rebuilds
    # and the running process keeps serving the previous commit. Restart them
    # so they start on the synced code. By container name: `runo exec` has no
    # RUNO_* values, so compose cannot interpolate the files there.
    runo exec -- "docker restart kodus_api kodus_worker kodus_webhooks" ||
        echo "::warning::[$PROFILE] restarting api/worker/webhooks failed — they may still run the previous commit"
    # Runo's data step retries automatically. Keep optional service readiness
    # outside it so one failed MCP/billing probe does not hide the real
    # container logs for 15min. A cold MCP manager runs its seeds under
    # ts-node before it listens, which takes longer than the old 5min.
    runo exec -- "timeout 900 bash -c 'until $READY; do sleep 5; done'"
    if [ "$PROFILE" = cloud ]; then
        # Fail if either client lacks its signing role. The integration suite
        # skips without the address, so check it before running the suite.
        for client in kodus_api kodus_security_scan_worker; do
            echo "[$PROFILE] checking OpenBao signing in $client"
            runo exec -- "docker exec $client printenv API_DEEP_SCAN_OPENBAO_ADDR | grep -qx 'https://runtime-openbao:8200'"
            runo exec -- "docker exec -w /usr/src/app -e API_NODE_ENV=test -e NODE_OPTIONS=--experimental-vm-modules $client node_modules/.bin/jest --runInBand --runTestsByPath libs/security-scan/infrastructure/cloud-signer.openbao.integration.spec.ts"
        done
        # OpenBao answers no one without a client certificate.
        runo exec -- "docker exec -i kodus_api node -" <scripts/preview/openbao-requires-client-cert.js
    fi
    # The recipe seeds as part of `up`'s data step, which runs BEFORE `push`
    # syncs this commit — and on an environment that already exists `up`
    # skips setup entirely, so the seed never sees the code being previewed.
    # Re-run it once here, after the sync and the health wait, so a change to
    # the seed takes effect on the deploy that introduces it. Non-fatal: a
    # preview that fails to re-seed still deploys with the previous data.
    runo exec -- pnpm run seed:preview ||
        echo "::warning::[$PROFILE] post-sync seed:preview failed — the preview may be carrying the previous commit's seed"
    echo "::endgroup::"
} >&2

URL=$(runo url --recipe "$RECIPE" | head -1)
# Sharing is useful to QA but must not prevent a valid application deploy
# from publishing its URL.
runo share qa >&2 || echo "::warning::[$PROFILE] preview deployed, but QA sharing failed" >&2
echo "$URL"
