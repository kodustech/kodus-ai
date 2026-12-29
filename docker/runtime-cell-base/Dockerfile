# The Kody Runtime cell base build task for Kodus Cloud (kodus-infra
# stacks/aws/runtime-control-plane, task <name>-cell-base): a package of the
# cell (scripts/runtime/dev-agent37/build-cell-base.sh --pack-only, run by
# .github/workflows/runtime-cell-base-image.yml from one commit) and the script
# that turns it into an agent37 template (--from-package). The image holds no
# key: ECS hands the task the fleet's agent37 key, and entrypoint.sh passes it
# to the script as a file.
#
#   build-cell-base.sh --pack-only <dir> --version <v> --installer <dir> --installer-ref <ref>
#   docker buildx build --platform linux/arm64 --build-context pkg=<dir> \
#     --build-context scripts=scripts/runtime/dev-agent37 docker/runtime-cell-base
FROM docker.io/library/alpine:3.23@sha256:469c9ea410b9215eaee7976ba6c0639039b444be8e5d638f7abbada189971eb2

# The base is pinned by digest; upgrade brings its packages (busybox, openssl)
# to the patched releases of the same Alpine branch at build time.
RUN apk upgrade --no-cache \
 && apk add --no-cache bash curl python3 coreutils ca-certificates \
 && install -d -m 0555 /opt/cell-base /opt/cell-base/pkg

COPY --chmod=0555 --from=scripts build-cell-base.sh /opt/cell-base/build-cell-base.sh
COPY --chmod=0555 entrypoint.sh /opt/cell-base/entrypoint.sh
# Files only: a --chmod on a directory COPY creates would drop its search bit.
COPY --chmod=0444 --from=pkg pkg.tgz pkg.env /opt/cell-base/pkg/

USER 1000:1000
ENTRYPOINT ["/opt/cell-base/entrypoint.sh"]
