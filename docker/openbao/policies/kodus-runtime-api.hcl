# The Kodus API: writes, replaces and deletes org secrets for the Runtime.
# It can never read a value back: no "read" on data/ or metadata/, and "list"
# (key names only) on the environment credentials' folders alone.
# "patch" changes the allowed hosts without the value (a JSON merge patch).
# Layout: runtime-kv/data/orgs/<organizationId>/secrets/<secretId>.
path "runtime-kv/data/orgs/+/secrets/+" {
  capabilities = ["create", "update", "patch"]
}

# Delete removes every version, so a deleted secret is gone for the injector.
path "runtime-kv/metadata/orgs/+/secrets/+" {
  capabilities = ["delete"]
}

# Environment credentials: each rotation gets a fresh reference. Claim readers
# receive only their pinned paths.
# Layout: runtime-kv/data/runtime/<organizationId>/<environmentId>/<ref>-v<N>.
path "runtime-kv/data/runtime/+/+/+" {
  capabilities = ["create", "update"]
}

# A superseded or removed credential is destroyed (every version of its key).
path "runtime-kv/metadata/runtime/+/+/+" {
  capabilities = ["delete"]
}

# An org's purge finds its environments and their credentials by name: list
# returns key names, never a value.
path "runtime-kv/metadata/runtime/+/" {
  capabilities = ["list"]
}

path "runtime-kv/metadata/runtime/+/+/" {
  capabilities = ["list"]
}
