# Deep Scan (API and worker): signs the OIDC assertions of cloud connections.
# One transit key per connection, deep-scan-transit/keys/cloud-c_<32 hex>,
# created non-exportable. It may create, read (public keys only: transit never
# returns a private key on read), configure and delete those keys, and sign
# with them. No export/, backup/ or restore/ path: a private key never leaves
# OpenBao. No KV path: it reads no Runtime secret.
path "deep-scan-transit/keys/cloud-c_*" {
  capabilities = ["create", "read", "update", "delete"]
}

path "deep-scan-transit/sign/cloud-c_*" {
  capabilities = ["update"]
}
