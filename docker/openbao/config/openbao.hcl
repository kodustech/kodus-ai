# OpenBao for the Kody Runtime's org secrets (docs/runtime/sandbox.md
# "Secrets: OpenBao"). Run as its own service; Kodus never links it.
#
# Production config, used as is by the installer and by Cloud (nothing here is
# dev-only). Start it with this directory, ONE listener file and ONE seal file:
#   bao server -config=/openbao/config -config=/openbao/listener/tls.hcl -config=/openbao/seal/static.hcl
#       (dev, self-hosted: OpenBao on the private network only)
#   bao server -config=/openbao/config -config=/openbao/listener/mtls.hcl -config=/openbao/seal/awskms.hcl
#       (Cloud, image docker/openbao/Dockerfile: client certificates required)
# It expects, mounted read-only at /openbao/secrets:
#   tls.pem, tls.key   the server certificate; SAN: runtime-openbao and the
#                      address the cells and the API dial
#   ca.pem             the CA of tls.pem (the healthcheck verifies with it)
#   client-ca.pem      listener/mtls.hcl only: the CAs whose client
#                      certificates are accepted
#   unseal.key         the 32-byte static seal key (static seal only)
#   api-role-id, api-secret-id, hub-role-id, hub-secret-id,
#   ops-admin-role-id, ops-admin-secret-id
#                      read once, by initialize.hcl, on the first start
# and from the environment: the storage connection (PG*, PGPASSFILE, or
# BAO_PG_CONNECTION_URL; production: sslmode=verify-full), BAO_API_ADDR and
# BAO_CLUSTER_ADDR (this node's own addresses: with HA each node names itself,
# never a load balancer), and BAO_OPS_ADMIN_CIDRS (initialize.hcl).
# Operating it: docs/runtime/self-hosted.md "OpenBao: operate it".
log_level  = "info"
log_format = "json"

# The Postgres Kodus already runs, in its own database: its backup covers the
# vault. OpenBao creates openbao_kv_store and openbao_ha_locks at its first
# start (create-database.sql makes the role the database's owner). HA on: one
# node takes the lock and is active; a second node on the same database is a
# standby that forwards to it.
storage "postgresql" {
  ha_enabled = "true"
}

# The listeners are in docker/openbao/listener (tls.hcl or mtls.hcl).

# Every request and response, values HMAC'd, to the container's stdout. Token accessors are written as they are: an
# accessor authenticates nothing, and it is what the operator ends a session with (scripts/runtime/openbao-revoke.sh,
# revoke by accessor), so the log has to name it. Tokens and secret values stay HMAC'd.
# OpenBao refuses to change an audit device in place: a store that already has one by this name, with other options,
# stays sealed at its next start. Change an option, or the description, only together with the name; the start then
# adds the new device and drops the old one (TestOpenBaoConfigOpensAStoreOfAnEarlierRelease).
audit "file" "stdout-accessors" {
  description = "OpenBao audit log"
  options = {
    file_path     = "stdout"
    hmac_accessor = "false"
  }
}
