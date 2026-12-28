# The Kodus hub: mints the per-claim token the cell's injector reads one org's
# secrets with, and revokes it when the claim ends. It can read no secret, and
# it writes no policy: a claim token carries one of two static, templated
# policies (kodus-runtime-claim-org, kodus-runtime-claim-environment) that read
# what the token's identity entity names in its metadata, and nothing else.
#
# - creates or tags an identity entity named runtime-claim-* with metadata only
#   (org, env, ref_<i>): allowed_parameters refuses every other parameter, so it
#   can never give an entity a policy, disable one, or touch one by id;
# - aliases such an entity on the token mount only (auth_token_*), and reads a
#   claim entity back by name (its id and aliases, no secret);
# - lists the auth mounts (sys/auth) to learn the token mount's accessor;
# - creates tokens only through the runtime-claim role, which allows only the
#   two claim policies and runtime-claim-* entity aliases, makes the token an
#   orphan, not renewable, with no default policy;
# - revokes a token by its accessor (the accessor cannot be used as a token) and
#   may look one up by it (ttl, policies: never the token itself).
path "identity/entity" {
  capabilities = ["create", "update"]
  allowed_parameters = {
    "name"     = ["runtime-claim-*"]
    "metadata" = []
  }
}

path "identity/entity/name/runtime-claim-*" {
  capabilities = ["read"]
}

path "identity/entity-alias" {
  capabilities = ["create", "update"]
  allowed_parameters = {
    "name"           = ["runtime-claim-*"]
    "canonical_id"   = []
    "mount_accessor" = ["auth_token_*"]
  }
}

path "sys/auth" {
  capabilities = ["read"]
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
