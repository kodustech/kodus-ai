# Policy of a claim token that reads an environment's credentials pinned for
# that claim (runtime-kv/data/runtime/<organizationId>/<environmentId>/<ref>-v<N>):
# the "org", "env" and "ref_<i>" metadata of the token's identity entity, which
# the hub sets. A slot whose metadata is missing matches nothing. Generated:
# one stanza per slot, CLAIM_TOKEN_MAX_REFS of them
# (apps/runtime/src/hub/claims/claim-secret-tokens.ts; an entity holds at most
# 64 metadata pairs).
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_0}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_1}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_2}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_3}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_4}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_5}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_6}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_7}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_8}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_9}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_10}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_11}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_12}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_13}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_14}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_15}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_16}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_17}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_18}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_19}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_20}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_21}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_22}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_23}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_24}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_25}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_26}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_27}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_28}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_29}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_30}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_31}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_32}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_33}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_34}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_35}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_36}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_37}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_38}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_39}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_40}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_41}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_42}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_43}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_44}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_45}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_46}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_47}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_48}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_49}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_50}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_51}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_52}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_53}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_54}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_55}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_56}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_57}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_58}}" {
  capabilities = ["read"]
}
path "runtime-kv/data/runtime/{{identity.entity.metadata.org}}/{{identity.entity.metadata.env}}/{{identity.entity.metadata.ref_59}}" {
  capabilities = ["read"]
}
