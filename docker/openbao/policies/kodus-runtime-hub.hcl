# The Kodus hub: mints the per-claim token the cell's injector reads one org's
# secrets with, and revokes it when the claim ends. It can read no secret.
#
# - writes the policy of one org, runtime-org-<organizationId>, which grants
#   read on that org's secrets and nothing else (the hub writes the same text
#   for the same org every time);
# - creates tokens only through the runtime-claim role, which allows no policy
#   outside runtime-org-*, makes the token an orphan, not renewable;
# - revokes a token by its accessor (the accessor cannot be used as a token) and
#   may look one up by it (ttl, policies: never the token itself).
# Layout: runtime-kv/data/orgs/<organizationId>/secrets/<secretId>.
path "sys/policies/acl/runtime-org-*" {
  capabilities = ["create", "update"]
}

path "auth/token/create/runtime-claim" {
  capabilities = ["update"]
}

path "auth/token/revoke-accessor" {
  capabilities = ["update"]
}

path "auth/token/lookup-accessor" {
  capabilities = ["update"]
}

path "sys/policies/acl/runtime-binding-*" {
  capabilities = ["create", "update"]
}
