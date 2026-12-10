# OpenBao's listeners, server TLS only: dev and self-hosted, where OpenBao is
# reachable only on the private network. With client certificates required:
# mtls.hcl. Start OpenBao with exactly one of the two.

listener "tcp" {
  address         = "0.0.0.0:8200"
  cluster_address = "0.0.0.0:8201"
  tls_cert_file   = "/openbao/secrets/tls.pem"
  tls_key_file    = "/openbao/secrets/tls.key"
  tls_min_version = "tls12"
}

# The container's own health probe (compose healthcheck: bao status), on
# loopback; the same certificate, verified, and never a client certificate, so
# the probe is the same with either listener file.
listener "tcp" {
  address                  = "127.0.0.1:8210"
  tls_cert_file            = "/openbao/secrets/tls.pem"
  tls_key_file             = "/openbao/secrets/tls.key"
  tls_min_version          = "tls12"
  tls_disable_client_certs = "true"
}
