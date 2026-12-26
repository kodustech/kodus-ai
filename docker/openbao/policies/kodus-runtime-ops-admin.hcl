# The operator's break-glass identity (AppRole kodus-runtime-ops-admin): what
# scripts/runtime/openbao-apply-roles.sh, openbao-rotate-secret-id.sh and
# openbao-revoke.sh need, and nothing else. No secret path: it reads no org
# secret and lists none. It cannot rewrite its own policy or role.
#
# It is still an administrator of the Runtime's secrets: it can rewrite the
# hub's policy and the hub's secret id, so its secret id is kept as the unseal
# key is (docs/runtime/self-hosted.md "OpenBao: operate it"). Its tokens last
# 15 minutes (initialize.hcl), from the addresses in BAO_OPS_ADMIN_CIDRS.

# The KV mount and the AppRole auth method (enabling an auth method needs sudo).
path "sys/mounts/runtime-kv" {
  capabilities = ["create", "update"]
}

# Deep Scan's transit mount (cloud connection signing keys). No path under it:
# ops-admin cannot sign, read or delete a key.
path "sys/mounts/deep-scan-transit" {
  capabilities = ["create", "update"]
}

# The mount's settings (versions kept per secret), never a secret: no data or metadata path is here.
path "runtime-kv/config" {
  capabilities = ["read", "update"]
}

path "sys/auth/approle" {
  capabilities = ["create", "update", "sudo"]
}

# The shipped policies of the API and the hub; the pre-claim-token injector's goes.
path "sys/policies/acl/kodus-runtime-api" {
  capabilities = ["create", "read", "update"]
}

path "sys/policies/acl/kodus-runtime-hub" {
  capabilities = ["create", "read", "update"]
}

path "sys/policies/acl/kodus-deep-scan" {
  capabilities = ["create", "read", "update"]
}

# The static, templated policies claim tokens carry.
path "sys/policies/acl/kodus-runtime-claim-org" {
  capabilities = ["create", "read", "update"]
}

path "sys/policies/acl/kodus-runtime-claim-environment" {
  capabilities = ["create", "read", "update"]
}

# The per-org (runtime-org-*) and per-binding (runtime-binding-*) policies the
# hub wrote before the claim policies were static: listed and removed, never
# written.
path "sys/policies/acl" {
  capabilities = ["list"]
}

path "sys/policies/acl/runtime-*" {
  capabilities = ["read", "delete"]
}

path "sys/policies/acl/kodus-runtime-injector" {
  capabilities = ["delete"]
}

# The token role the hub mints claim tokens through.
path "auth/token/roles/runtime-claim" {
  capabilities = ["create", "read", "update"]
}

# The API's and the hub's AppRoles: their parameters and their role ids.
path "auth/approle/role/kodus-runtime-api" {
  capabilities = ["create", "read", "update"]
}

path "auth/approle/role/kodus-runtime-hub" {
  capabilities = ["create", "read", "update"]
}

path "auth/approle/role/kodus-deep-scan" {
  capabilities = ["create", "read", "update"]
}

path "auth/approle/role/kodus-deep-scan/role-id" {
  capabilities = ["read", "update"]
}

path "auth/approle/role/kodus-deep-scan/custom-secret-id" {
  capabilities = ["update"]
}

path "auth/approle/role/kodus-deep-scan/secret-id" {
  capabilities = ["list"]
}

path "auth/approle/role/kodus-deep-scan/secret-id-accessor/*" {
  capabilities = ["update"]
}

path "auth/approle/role/kodus-runtime-api/role-id" {
  capabilities = ["read", "update"]
}

path "auth/approle/role/kodus-runtime-hub/role-id" {
  capabilities = ["read", "update"]
}

path "auth/approle/role/kodus-runtime-injector" {
  capabilities = ["delete"]
}

# Secret id rotation of the three AppRoles (its own included): register a new
# value, list the accessors, look one up, destroy the old one.
path "auth/approle/role/kodus-runtime-api/custom-secret-id" {
  capabilities = ["update"]
}

path "auth/approle/role/kodus-runtime-hub/custom-secret-id" {
  capabilities = ["update"]
}

path "auth/approle/role/kodus-runtime-ops-admin/custom-secret-id" {
  capabilities = ["update"]
}

path "auth/approle/role/kodus-runtime-api/secret-id" {
  capabilities = ["list"]
}

path "auth/approle/role/kodus-runtime-hub/secret-id" {
  capabilities = ["list"]
}

path "auth/approle/role/kodus-runtime-ops-admin/secret-id" {
  capabilities = ["list"]
}

path "auth/approle/role/kodus-runtime-api/secret-id-accessor/*" {
  capabilities = ["update"]
}

path "auth/approle/role/kodus-runtime-hub/secret-id-accessor/*" {
  capabilities = ["update"]
}

path "auth/approle/role/kodus-runtime-ops-admin/secret-id-accessor/*" {
  capabilities = ["update"]
}

# A leaked token ends by its accessor (a claim token, a hub or API session;
# the audit log names accessors).
path "auth/token/revoke-accessor" {
  capabilities = ["update"]
}

# Its own token ends with the script that used it.
path "auth/token/revoke-self" {
  capabilities = ["update"]
}
