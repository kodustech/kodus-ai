# syntax=docker/dockerfile:1.7
# `# syntax=...` on line 1 enables BuildKit features like `--mount=type=cache`
# and `--mount=type=secret`. Requires BuildKit (default in Docker 23+).

# Global ARGs — must be declared before the first FROM so the stages below
# can use them.
ARG BUN_VERSION=1.2.12
# Base images are pinned by digest: a tag can be repointed, a digest cannot.
# Bump the tag and its digest together (`docker buildx imagetools inspect
# <image>:<tag>`). Dependabot reads literal FROM lines only, not these ARGs.
ARG BUN_IMAGE_DIGEST=sha256:d56cd65ffd4101fe999eb6940e3bfe2a59d9bd021cdb9bca3305267b6cff0b79
# Alpine (musl): far fewer packages than Debian slim, so far fewer CVEs to
# carry. Everything the runtime ships was checked on musl: bun (its -alpine
# build), betterleaks and osv-scanner (static), ast-grep (glibc-only release,
# runs through gcompat), @datadog/pprof (musl prebuild) and kodus-graph.
ARG NODE_IMAGE=docker.io/library/node:24.24.0-alpine3.24@sha256:0a86784c21bbebb1d901d01fcfb06659da580c0d7e81a712d93e4fa2fb3a89f0

FROM ${NODE_IMAGE} AS base
WORKDIR /usr/src/app

ARG API_CLOUD_MODE=false

ENV API_CLOUD_MODE=${API_CLOUD_MODE}
ENV API_DEVELOPMENT_MODE=false
# Keep per-release values in build and runtime-common so both dependency
# stages survive a tag change.

# pnpm's default fetch timeout (60s) can be tight for slow paths to
# registry.npmjs.org from the GitHub Actions runners; raise it globally.
# Inherited by `deps` and `prod-deps` since they FROM base.
ENV npm_config_fetch_timeout=600000

RUN apk add --no-cache ca-certificates git python3 make g++ procps

RUN corepack disable \
  && npm i -g pnpm@10.34.1

FROM base AS deps
# pnpm-workspace.yaml carries overrides/catalog/nodeLinker since the pnpm 11
# migration moved them out of package.json/.npmrc. Without it here, the frozen
# install sees empty overrides and aborts (ERR_PNPM_LOCKFILE_CONFIG_MISMATCH).
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./

# Install dependencies.
# `--store-dir` points pnpm at a BuildKit cache mount so the
# content-addressable store survives across builds. pnpm's store is safe
# under concurrent access (atomic writes), so `sharing=shared` lets the
# parallel bake targets reuse it without lock waits.
#
# The `npmrc` BuildKit secret (optional) lets CI inject auth for the
# @kodus registry without the token ever landing in an image layer.
# Usage: `docker buildx build --secret id=npmrc,src=$HOME/.npmrc ...`.
# When the secret is absent (required=false), the repo-local .npmrc
# copied above stays in effect — today that file only holds registry
# URLs, no tokens, so builds still work unauthenticated.
#
# github_token (optional) authenticates @vscode/ripgrep's postinstall
# download against the GitHub releases API — anonymous calls from shared
# CI runner IPs are rate-limited (403) and abort the whole install. Empty
# or absent secret → unauthenticated, same as a local build.
RUN --mount=type=secret,id=npmrc,target=/root/.npmrc,required=false \
    --mount=type=secret,id=github_token,required=false \
    --mount=type=cache,target=/pnpm-store,sharing=shared \
    if [ -s /run/secrets/github_token ]; then export GITHUB_TOKEN="$(cat /run/secrets/github_token)"; fi \
 && pnpm install --frozen-lockfile --store-dir /pnpm-store

FROM deps AS build
ARG API_CLOUD_MODE=false
ENV API_CLOUD_MODE=${API_CLOUD_MODE}

ARG RELEASE_VERSION=local
ENV RELEASE_VERSION=$RELEASE_VERSION
ENV SENTRY_RELEASE=$RELEASE_VERSION
# true only in the Kody Runtime environment (.kodus/runtime/compose.yml): one
# chunk per folder and source maps without the source text, so a Proof can
# count the changed lines that ran (webpack.config.js). Release images keep
# the single bundle.
ARG RUNTIME_COVERAGE_BUILD=false
ENV WEBPACK_RUNTIME_COVERAGE=${RUNTIME_COVERAGE_BUILD}

COPY . .

# Generate environment.ts by replacing placeholders and removing declaration lines
RUN sed -e "s/__CLOUD_MODE__/${API_CLOUD_MODE}/g" \
        -e "s/__DEVELOPMENT_MODE__/false/g" \
        -e "/declare const/d" \
        libs/ee/configs/environment/environment.template.ts > libs/ee/configs/environment/environment.ts

# Persist webpack's incremental filesystem cache (node_modules/.cache/webpack,
# the default when cache.type='filesystem' with no cacheDirectory — see
# webpack.config.js) across builds via a BuildKit cache mount. Without this the
# `COPY . .` above invalidates the layer on every source change and webpack
# recompiles all 6 apps from scratch (~3min). With it, only the changed modules
# rebuild → seconds. sharing=private because build:apps runs the 6 nest builds in
# parallel against one shared cache dir.
RUN --mount=type=cache,target=/usr/src/app/node_modules/.cache,sharing=locked \
    pnpm run build:apps && pnpm exec nest build runtime-fleet && pnpm run build:migrations

# Install production dependencies only
FROM base AS prod-deps
# See deps stage: pnpm-workspace.yaml must be present for overrides/catalog to
# resolve under --frozen-lockfile.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./

# --prod skips devDependencies (TypeScript, Nest CLI, Jest, ESLint, etc.)
# since the `build` stage already produced the compiled output in
# ../build/usr/src/app/dist. The shared pnpm store means packages already
# downloaded by `deps` are hardlinked, not re-fetched.
# github_token: same ripgrep-postinstall rate-limit story as `deps` —
# this stage re-runs postinstall scripts on its own node_modules.
RUN --mount=type=secret,id=npmrc,target=/root/.npmrc,required=false \
    --mount=type=secret,id=github_token,required=false \
    --mount=type=cache,target=/pnpm-store,sharing=shared \
    if [ -s /run/secrets/github_token ]; then export GITHUB_TOKEN="$(cat /run/secrets/github_token)"; fi \
 && pnpm install --frozen-lockfile --prod --store-dir /pnpm-store

# Dedicated stage for the bun binary. Using the official oven/bun image
# instead of `curl bun.sh/install | bash` because:
#   - Docker Hub CDN is more reliable for tagged images than GitHub releases
#     (the install script's internal curl hit 504s on GitHub during builds).
#   - Buildx caches the pulled image; subsequent builds skip the download.
#   - Eliminates `curl`/`unzip` installed just to delete them later.
# BUN_VERSION is declared as a global ARG at the top of this file.
FROM docker.io/oven/bun:${BUN_VERSION}-alpine@${BUN_IMAGE_DIGEST} AS bun-source

# The deterministic evidence pass (RunAnalyzersStage) shells out to these
# inside the sandbox. Fetched in their own stages so no curl or Go toolchain
# lingers in the runtime image — same pattern as the bun binary above. Pinned:
# an unpinned scanner would change findings between reviews, and the versions
# here must match e2b-sandbox/template.ts and
# apps/runtime-cell/sandbox-image/Dockerfile so the sandboxes cannot drift
# apart. TARGETARCH matters because prod/QA build arm64 and self-hosted builds
# both arches. Pinned to BUILDPLATFORM so the work runs natively and needs no
# QEMU — only the output binary is target-arch.
#
# betterleaks and osv-scanner are built from their tagged source rather than
# taken from the release binaries: those were linked with a Go and with
# libraries that have since had security fixes. The tag must resolve to the
# pinned commit; Go modules are checked against go.sum and the checksum
# database. betterleaks takes the fixed compress and x/net (x/net brings the
# fixed x/text and x/crypto), osv-scanner the fixed x/net.
FROM --platform=$BUILDPLATFORM docker.io/library/golang:1.27.5-bookworm@sha256:d4287285014a0f2664e06158c254c19ac707abbdc2120e66cf6a5b6b6d29ed8f AS analyzer-build
ARG TARGETARCH
ARG BETTERLEAKS_VERSION=1.10.1
ARG BETTERLEAKS_COMMIT=39d5bdcf34db54e944facac5cf6e8b03db5e2b99
ARG OSV_SCANNER_VERSION=2.7.1
ARG OSV_SCANNER_COMMIT=02f96a40691c2d155fdda799af436e111231e365
ENV CGO_ENABLED=0 GOOS=linux GOFLAGS=-trimpath
RUN git clone -q -c advice.detachedHead=false --depth 1 --branch "v${BETTERLEAKS_VERSION}" \
       https://github.com/betterleaks/betterleaks /src/betterleaks \
  && test "$(git -C /src/betterleaks rev-parse HEAD)" = "$BETTERLEAKS_COMMIT" \
  && cd /src/betterleaks \
  && go get github.com/klauspost/compress@v1.20.2 golang.org/x/net@v0.64.0 \
  && GOARCH=$TARGETARCH go build -ldflags "-s -w -X github.com/betterleaks/betterleaks/version.Version=${BETTERLEAKS_VERSION}" \
       -o /out/betterleaks . \
  && cp LICENSE /out/betterleaks.LICENSE \
  && git clone -q -c advice.detachedHead=false --depth 1 --branch "v${OSV_SCANNER_VERSION}" \
       https://github.com/google/osv-scanner /src/osv-scanner \
  && test "$(git -C /src/osv-scanner rev-parse HEAD)" = "$OSV_SCANNER_COMMIT" \
  && cd /src/osv-scanner \
  && go get golang.org/x/net@v0.64.0 \
  && GOARCH=$TARGETARCH go build -ldflags "-s -w -X github.com/google/osv-scanner/v2/internal/version.OSVVersion=${OSV_SCANNER_VERSION} -X github.com/google/osv-scanner/v2/cmd/osv-scanner/internal/cmd.commit=${OSV_SCANNER_COMMIT}" \
       -o /out/osv-scanner ./cmd/osv-scanner \
  && cp LICENSE /out/osv-scanner.LICENSE \
  && test -s /out/betterleaks && test -s /out/osv-scanner

FROM --platform=$BUILDPLATFORM docker.io/library/debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS analyzer-source
ARG TARGETARCH
ARG AST_GREP_VERSION=0.45.3
ARG AST_GREP_SHA256_AMD64=f8ac830881339d1edee6b2652f54798c0f4da5a827f2db38a08ee31117783ce8
ARG AST_GREP_SHA256_ARM64=b39cfbc58da4b869a88b8a4bc57bd5deb0d24541e704cf7c257da7b53ec81c8f
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl unzip \
  && case "$TARGETARCH" in \
       amd64) ag=x86_64; ag_sum=$AST_GREP_SHA256_AMD64 ;; \
       arm64) ag=aarch64; ag_sum=$AST_GREP_SHA256_ARM64 ;; \
       *) echo "unsupported TARGETARCH '$TARGETARCH'" >&2; exit 1 ;; \
     esac \
  && curl -fsSL -o /tmp/ast-grep.zip \
       "https://github.com/ast-grep/ast-grep/releases/download/${AST_GREP_VERSION}/app-${ag}-unknown-linux-gnu.zip" \
  && echo "${ag_sum}  /tmp/ast-grep.zip" | sha256sum -c - \
  && unzip -o /tmp/ast-grep.zip ast-grep -d / \
  && chmod +x /ast-grep && test -s /ast-grep

FROM ${NODE_IMAGE} AS runtime-common
LABEL org.opencontainers.image.source="https://github.com/kodustech/kodus-ai"
WORKDIR /usr/src/app
ENV NODE_ENV=production

# Redeclare ARGs to make them available in this stage
ARG API_CLOUD_MODE=false
ARG RELEASE_VERSION=local
ARG KODUS_GRAPH_VERSION=0.3.4

# Set ENVs for runtime
ENV API_CLOUD_MODE=${API_CLOUD_MODE}
ENV API_DEVELOPMENT_MODE=false
ENV RELEASE_VERSION=${RELEASE_VERSION}
ENV SENTRY_RELEASE=${RELEASE_VERSION}
ENV PATH="/home/node/.bun/bin:${PATH}"

# `apk upgrade` takes the distro's security fixes released after the base
# image was built. gcompat lets the glibc-only ast-grep release run on musl.
# The rest keeps the GNU tools the Debian image had, so nothing that ran there
# changes behavior on busybox: the local sandbox and the agent's exec tool run
# grep/find/cat/head/tail/wc (ALLOWED_PROGRAMS in local-sandbox.service.ts;
# busybox grep reads stdin when given no path and lacks --include/-P), and the
# bash scripts shipped under scripts/ are run in the container by operators.
# npm is removed: nothing in this image runs it (the entrypoints call node
# directly), and the tar it bundles has unfixed flaws no npm release has taken.
RUN apk upgrade --no-cache \
  && apk add --no-cache ca-certificates procps git ripgrep gcompat openssh-client \
    grep findutils coreutils bash sed gawk tar gzip which \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

# Copy the bun binary from the official image.
COPY --from=bun-source /usr/local/bin/bun /usr/local/bin/bun

COPY --chown=1000:1000 --from=prod-deps /usr/src/app/node_modules ./node_modules
COPY --chown=1000:1000 --from=build /usr/src/app/dist ./dist
COPY --chown=1000:1000 --from=build /usr/src/app/libs/agents/skills ./libs/agents/skills
COPY --chown=1000:1000 --from=build /usr/src/app/package.json ./package.json
COPY --chown=1000:1000 --from=build /usr/src/app/default-kodus-config.yml ./default-kodus-config.yml
COPY --chown=1000:1000 --from=build /usr/src/app/kodus-config.yml ./kodus-config.yml
COPY --chown=1000:1000 --from=build /usr/src/app/scripts ./scripts
COPY --chown=1000:1000 --from=build /usr/src/app/tsconfig-paths-bootstrap.js ./tsconfig-paths-bootstrap.js

COPY --chmod=0755 docker/prod-entrypoint.sh /usr/local/bin/prod-entrypoint
COPY --chmod=0755 docker/prod-entrypoint-mcp-manager.sh /usr/local/bin/prod-entrypoint-mcp-manager

# Ensure the working directory is owned by user 1000 so Node can read
# the tree as a non-root user. The image no longer writes files into
# /usr/src/app at runtime (TypeORM CLI logs stream to stdout via
# ormconfig.ts `logger: 'advanced-console'`), so this is strictly an
# ownership fix for the non-root USER 1000 below — not a write path.
RUN chown 1000:1000 /usr/src/app

USER 1000

# Install kodus-graph for the runtime user so self-hosted worker images can
# find it through $HOME/.bun/bin after dropping root privileges.
RUN bun install -g @kodus/kodus-graph@${KODUS_GRAPH_VERSION}
USER root
RUN printf '%s\n' '#!/bin/sh' 'exec /home/node/.bun/bin/kodus-graph "$@"' > /usr/local/bin/kodus-graph \
  && chmod 0755 /usr/local/bin/kodus-graph
USER 1000

ENTRYPOINT ["/usr/local/bin/prod-entrypoint"]

FROM runtime-common AS api
CMD ["node", "dist/apps/api/main.js"]
FROM runtime-common AS webhooks
CMD ["node", "dist/apps/webhooks/main.js"]
FROM runtime-common AS worker
# Only the worker runs the code-review pipeline, so only it needs the analyzer.
# RunAnalyzersStage resolves it from PATH.
COPY --from=analyzer-build /out/betterleaks /usr/local/bin/betterleaks
COPY --from=analyzer-build /out/osv-scanner /usr/local/bin/osv-scanner
# Structural search for custom review agents (the `astGrep` tool). Only the
# `ast-grep` name: on Linux `sg` is util-linux's setgroups.
COPY --from=analyzer-source /ast-grep /usr/local/bin/ast-grep
CMD ["node", "dist/apps/worker/main.js"]
# Kody Runtime control plane (ADR-045): the hub (WebSocket + mTLS for the
# cells, internal HTTP for the worker) and the runtime-worker (DBOS). Their
# own slim base: no bun, kodus-graph, git, ripgrep, ssh, scripts or skills
# (the hub faces the internet). Neither runs product migrations; each applies
# the versioned Runtime migrations it owns. RUNTIME_PRODUCTION_IMAGE=1 makes
# both refuse the test-only and dev switches (plaintext mode, insecure cells,
# the fake environment driver). The base is pinned by digest, as the cell's
# images are: the hub faces the internet.
# Same Node and libc as prod-deps (NODE_IMAGE), so its node_modules run here.
FROM docker.io/library/node:24.24.0-alpine3.24@sha256:0a86784c21bbebb1d901d01fcfb06659da580c0d7e81a712d93e4fa2fb3a89f0 AS runtime-control-plane
LABEL org.opencontainers.image.source="https://github.com/kodustech/kodus-ai"
WORKDIR /usr/src/app
ENV NODE_ENV=production \
    RUNTIME_PRODUCTION_IMAGE=1 \
    RUN_MIGRATIONS=false
# As the product stage: the distro's security fixes released after the base,
# and no npm.
RUN apk upgrade --no-cache \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
COPY --chown=1000:1000 --from=prod-deps /usr/src/app/node_modules ./node_modules
COPY --chown=1000:1000 --from=build /usr/src/app/dist/apps/runtime ./dist/apps/runtime
# The read-only role's grants, applied by the schema runner after the migrations (shared/persistence/reader-grants.ts).
COPY --chown=1000:1000 --from=build /usr/src/app/scripts/runtime/runtime-reader-grants.sql ./scripts/runtime/runtime-reader-grants.sql
COPY --chown=1000:1000 --from=build /usr/src/app/package.json ./package.json
USER 1000

FROM runtime-control-plane AS runtime-hub
CMD ["node", "dist/apps/runtime/hub/main.js"]

FROM runtime-control-plane AS runtime-worker
CMD ["node", "dist/apps/runtime/worker/main.js"]

# The preview edge (docs/runtime/preview-urls.md): serves *.RUNTIME_PREVIEW_DOMAIN to
# browsers and takes the cells' preview tunnels (mTLS). Its own deployment, same image.
FROM runtime-control-plane AS runtime-preview-edge
CMD ["node", "dist/apps/runtime/edge/main.js"]

# runtime-fleet (docs/runtime/host-providers.md §4.1): makes and removes the hosts
# of perRun pools; the only process that holds a host provider key. The same image
# runs `apply -f <dir>` from the deploy pipeline to write the pools (§5.2):
#   docker run --rm -e RUNTIME_DATABASE_URL -v ./pools:/pools:ro <image> \
#     node dist/apps/runtime/fleet/main.js apply -f /pools
# The build stage compiles it with its own `nest build runtime-fleet` (build:apps in
# package.json does not include it); the check below stops the image if that ever drifts.
FROM runtime-control-plane AS runtime-fleet
RUN test -s dist/apps/runtime/fleet/main.js \
 || { echo "dist/apps/runtime/fleet/main.js is missing: build:apps must run 'nest build runtime-fleet'" >&2; exit 1; }
CMD ["node", "dist/apps/runtime/fleet/main.js"]

FROM runtime-common AS mcp-manager
ENTRYPOINT ["/usr/local/bin/prod-entrypoint-mcp-manager"]
CMD ["node", "dist/apps/mcp-manager/main.js"]
