# Break-glass for the Runtime's OpenBao (scripts/runtime/openbao-admin.sh,
# docs/runtime/sandbox.md "Operating OpenBao"). Self-initialization revokes
# the root token and makes no recovery keys, so this AppRole is the only way
# to rotate or revoke an AppRole secret id, revoke a leaked token by its
# accessor, or re-apply the shipped policies after an upgrade. Its secret id is
# a file the installer writes before the first start and the operator then
# keeps offline, next to the unseal key.
#
# It reads no secret (nothing on runtime-kv, identity or sys/ beyond the
# runtime policies) and has no sudo. It can rewrite the runtime policies,
# which is what an upgrade needs: so whoever holds it can widen them. Keep the
# secret id offline and rotate it (openbao-admin.sh rotate kodus-runtime-admin)
# after each use.

# AppRole kodus-runtime-api: its settings, role id, and secret ids (generate, set,
# list accessors, look up and destroy by id or accessor).
path "auth/approle/role/kodus-runtime-api" {
  capabilities = ["read", "update"]
}

path "auth/approle/role/kodus-runtime-api/*" {
  capabilities = ["create", "read", "update", "list"]
}

# AppRole kodus-runtime-hub: its settings, role id, and secret ids (generate, set,
# list accessors, look up and destroy by id or accessor).
path "auth/approle/role/kodus-runtime-hub" {
  capabilities = ["read", "update"]
}

path "auth/approle/role/kodus-runtime-hub/*" {
  capabilities = ["create", "read", "update", "list"]
}

# AppRole kodus-runtime-admin: its settings, role id, and secret ids (generate, set,
# list accessors, look up and destroy by id or accessor).
path "auth/approle/role/kodus-runtime-admin" {
  capabilities = ["read", "update"]
}

path "auth/approle/role/kodus-runtime-admin/*" {
  capabilities = ["create", "read", "update", "list"]
}

# The shipped policies, re-applied on upgrade.
path "sys/policies/acl/kodus-runtime-*" {
  capabilities = ["create", "read", "update"]
}

# The per-org and per-binding policies the hub wrote before the claim
# policies became static: removed, never written.
path "sys/policies/acl/runtime-*" {
  capabilities = ["read", "delete"]
}

path "sys/policies/acl" {
  capabilities = ["list"]
}

# The claim token role, re-applied on upgrade.
path "auth/token/roles/runtime-claim" {
  capabilities = ["create", "read", "update"]
}

# A leaked token ends by its accessor (a claim token, a hub or API session).
path "auth/token/revoke-accessor" {
  capabilities = ["update"]
}

path "auth/token/lookup-accessor" {
  capabilities = ["update"]
}

# The shared injector AppRole and policy of stores made before per-claim
# tokens (it read every org's secrets): removed, never written.
path "auth/approle/role/kodus-runtime-injector" {
  capabilities = ["delete"]
}

path "sys/policies/acl/kodus-runtime-injector" {
  capabilities = ["delete"]
}
