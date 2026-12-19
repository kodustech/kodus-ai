# Base pinned to the multi-arch index digest so reproducible builds
# can't be invalidated by the upstream tag moving under us. Bump this
# when cycling RabbitMQ versions.
# rabbitmq:4.3.8-management (linux/amd64,arm64,arm/v7,ppc64le,s390x)
FROM docker.io/library/rabbitmq:4.3.8-management@sha256:92c85942f6ed6e17a7da56cb4f7b721ee708c472217a9b506717ac11314622a6

# The digest pin also freezes the Ubuntu packages under RabbitMQ, so they never
# get security fixes on their own: apply them at build time.
RUN set -eux; \
    apt-get update; \
    apt-get upgrade -y --no-install-recommends; \
    rm -rf /var/lib/apt/lists/*

# No delayed-message plugin: it is unmaintained and cannot run on RabbitMQ
# >= 4.3 (#1663). Kodus delays retries with TTL wait queues instead
# (libs/core/infrastructure/queue/config/rabbitmq-retry-topology.ts).

# The base image already ships rabbitmqadmin v2 (/usr/local/bin). 4.3 no
# longer bundles the v1 Python client this image used to copy over it; nothing
# in this image calls rabbitmqadmin (init-definitions.sh uses rabbitmqctl).
RUN rabbitmq-plugins enable --offline rabbitmq_management rabbitmq_prometheus

# Provide default configuration artifacts. In production these files will be
# replaced by cloud-init before the container starts so we keep the defaults
# minimal and suitable for local development.
COPY rabbitmq.conf /etc/rabbitmq/rabbitmq.conf

COPY init-definitions.sh /usr/local/bin/init-definitions.sh
RUN chmod +x /usr/local/bin/init-definitions.sh
