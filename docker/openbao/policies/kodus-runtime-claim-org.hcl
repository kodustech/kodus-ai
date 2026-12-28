# Policy of a claim token that reads one org's secrets
# (runtime-kv/data/orgs/<organizationId>/secrets/<secretId>). The org is the
# "org" metadata of the token's identity entity, which the hub sets; OpenBao
# refuses a templated value with "/" in it, so it names one path segment.
path "runtime-kv/data/orgs/{{identity.entity.metadata.org}}/secrets/+" {
  capabilities = ["read"]
}
