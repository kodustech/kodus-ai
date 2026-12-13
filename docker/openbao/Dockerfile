# OpenBao for Kodus Cloud: the upstream image, unmodified, plus what the Cloud
# task needs and cannot mount:
#   /openbao/plugins/  the kms-aws v0.1.1 plugin the awskms seal runs
#                      (docker/openbao/seal/awskms.hcl), as
#                      openbao-plugin-kms-aws and, the same file,
#                      openbao-plugin-kms-aws_linux_<amd64|arm64>
#   /openbao/config/   openbao.hcl and initialize.hcl
#   /openbao/policies/ the policies initialize.hcl reads
#   /openbao/listener/ tls.hcl and mtls.hcl
#   /openbao/seal/     static.hcl and awskms.hcl
#   /openbao/rds/global-bundle.pem  the AWS RDS CA bundle, for sslmode=verify-full
# Everything is fetched here, at build time, and checked against a SHA-256
# pinned below as a constant (not a build arg): a mismatch fails the build.
# Nothing is downloaded when OpenBao starts. Dev and self-hosted run the
# upstream image with these files mounted and the static seal.
#
#   docker buildx build --platform linux/arm64,linux/amd64 -f docker/openbao/Dockerfile docker/openbao
#
# Bumping: the image digest (both FROM lines), the plugin version with its
# checksums (checksums-kms-aws.txt of the release: the .tar.gz line and the
# binary line of each arch), the RDS bundle's checksum when AWS adds a CA.

FROM openbao/openbao:2.7.3@sha256:ba4b133eb9586630024e71a617e66f37f29cc3534cdd46a6233e098ceded8dc9 AS fetch
ARG TARGETARCH
USER root
RUN set -eu; \
    version=0.1.1; \
    case "${TARGETARCH:-amd64}" in \
      amd64) asset=openbao-plugin-kms-aws_linux_amd64_v1; arch=amd64; \
             tar_sum=f00ebed7fa1cbec080e0fed908e167125bc14b266df7e4af845f82aa4650ed4e; \
             bin_sum=0dffe0a159a5bdbeb147a892595fe517de858f48a99a64f33fabc775af0eec76 ;; \
      arm64) asset=openbao-plugin-kms-aws_linux_arm64_v8; arch=arm64; \
             tar_sum=8f173d8590d3df52c3501dd3af79b5f90fbc8ae4386b04abb706ca8b82a55b23; \
             bin_sum=986487f17d30123b4730cf412ad2267f7ef4cfe637c75252ed6d13294673bae2 ;; \
      *) echo "no pinned kms-aws plugin for ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    wget -q -O /tmp/plugin.tar.gz "https://github.com/openbao/openbao-plugins/releases/download/kms-aws-v${version}/${asset}.tar.gz"; \
    echo "${tar_sum}  /tmp/plugin.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/plugin.tar.gz -C /tmp "${asset}"; \
    echo "${bin_sum}  /tmp/${asset}" | sha256sum -c -; \
    mkdir -p /out/plugins /out/rds; \
    install -m 0755 "/tmp/${asset}" /out/plugins/openbao-plugin-kms-aws; \
    ln /out/plugins/openbao-plugin-kms-aws "/out/plugins/openbao-plugin-kms-aws_linux_${arch}"; \
    wget -q -O /out/rds/global-bundle.pem https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem; \
    echo "90a6f1a7978a1b1b096dca6c57511ca48d3b8cf052f8e704baf358f34ea2f21b  /out/rds/global-bundle.pem" | sha256sum -c -; \
    chmod 0444 /out/rds/global-bundle.pem

FROM openbao/openbao:2.7.3@sha256:ba4b133eb9586630024e71a617e66f37f29cc3534cdd46a6233e098ceded8dc9
COPY --from=fetch --chown=root:root /out/plugins/ /openbao/plugins/
COPY --from=fetch --chown=root:root /out/rds/ /openbao/rds/
COPY --chown=root:root config/ /openbao/config/
COPY --chown=root:root policies/ /openbao/policies/
COPY --chown=root:root listener/ /openbao/listener/
COPY --chown=root:root seal/ /openbao/seal/
