# OpenBao's listeners with client certificates required on 8200 (Cloud, and
# any deployment where OpenBao is reachable beyond its own private network):
# a TLS handshake without a certificate that chains to client-ca.pem fails
# before any request is read. client-ca.pem is a bundle: the hub's cell CA
# (RUNTIME_TLS_CA: the cells' identities, which the injector and the cell
# agent present) and the CA of the API's and the hub's OpenBao client
# certificates (never the hub's cell CA: such a certificate would also be a
# cell identity to the hub). Without client certificates: tls.hcl.

listener "tcp" {
  address                            = "0.0.0.0:8200"
  cluster_address                    = "0.0.0.0:8201"
  tls_cert_file                      = "/openbao/secrets/tls.pem"
  tls_key_file                       = "/openbao/secrets/tls.key"
  tls_min_version                    = "tls12"
  tls_require_and_verify_client_cert = "true"
  tls_client_ca_file                 = "/openbao/secrets/client-ca.pem"
}

# The container's own health probe (compose healthcheck: bao status), on
# loopback; the same certificate, verified, and never a client certificate.
listener "tcp" {
  address                  = "127.0.0.1:8210"
  tls_cert_file            = "/openbao/secrets/tls.pem"
  tls_key_file             = "/openbao/secrets/tls.key"
  tls_min_version          = "tls12"
  tls_disable_client_certs = "true"
}
