# Runs once, on the first start against empty storage (self-initialization,
# https://openbao.org/docs/configuration/self-init/). No root token survives
# it and none is ever printed. The role and secret ids come from files the
# installer (or scripts/runtime/dev-openbao.sh) writes: api-*, hub-* and
# admin-* (role-id, secret-id). A store that already exists never runs this
# file again: a change to it or to the policies reaches that store through
# scripts/runtime/openbao-admin.sh apply (the admin AppRole below).
#
# Who reads org secrets (docs/runtime/sandbox.md "Secrets: OpenBao"): no
# standing identity. The hub (AppRole kodus-runtime-hub) mints, per claim, a
# short-lived token through the token role runtime-claim, bound to an identity
# entity whose metadata names the org (and, for environment credentials, the
# environment and the pinned refs). The token's one policy is static and
# templated on that metadata (kodus-runtime-claim-org or
# kodus-runtime-claim-environment); the hub writes no policy. The cell's
# injector uses the token for that claim only. A dedicated cell (self-hosted,
# or one org's own cell) may still hold a static AppRole narrowed to its org:
# docker/openbao/policies/kodus-runtime-injector-dedicated.hcl.example.
initialize "runtime" {
  request "mount-kv" {
    operation = "update"
    path      = "sys/mounts/runtime-kv"
    data = {
      type        = "kv"
      description = "Kody Runtime org secrets"
      options = {
        version = "2"
      }
    }
  }

  request "policy-api" {
    operation = "update"
    path      = "sys/policies/acl/kodus-runtime-api"
    data = {
      policy = {
        eval_source = "file"
        eval_type   = "string"
        path        = "/openbao/policies/kodus-runtime-api.hcl"
      }
    }
  }

  request "enable-approle" {
    operation = "update"
    path      = "sys/auth/approle"
    data = {
      type = "approle"
    }
  }

  request "role-api" {
    operation = "update"
    path      = "auth/approle/role/kodus-runtime-api"
    data = {
      token_policies          = ["kodus-runtime-api"]
      token_no_default_policy = true
      token_ttl               = "1h"
      token_max_ttl           = "4h"
      secret_id_ttl           = "0"
    }
  }

  request "role-api-id" {
    operation = "update"
    path      = "auth/approle/role/kodus-runtime-api/role-id"
    data = {
      role_id = {
        eval_source = "file"
        eval_type   = "string"
        path        = "/openbao/secrets/api-role-id"
      }
    }
  }

  request "role-api-secret" {
    operation = "update"
    path      = "auth/approle/role/kodus-runtime-api/custom-secret-id"
    data = {
      secret_id = {
        eval_source = "file"
        eval_type   = "string"
        path        = "/openbao/secrets/api-secret-id"
      }
    }
  }

  request "policy-hub" {
    operation = "update"
    path      = "sys/policies/acl/kodus-runtime-hub"
    data = {
      policy = {
        eval_source = "file"
        eval_type   = "string"
        path        = "/openbao/policies/kodus-runtime-hub.hcl"
      }
    }
  }

  request "policy-claim-org" {
    operation = "update"
    path      = "sys/policies/acl/kodus-runtime-claim-org"
    data = {
      policy = {
        eval_source = "file"
        eval_type   = "string"
        path        = "/openbao/policies/kodus-runtime-claim-org.hcl"
      }
    }
  }

  request "policy-claim-environment" {
    operation = "update"
    path      = "sys/policies/acl/kodus-runtime-claim-environment"
    data = {
      policy = {
        eval_source = "file"
        eval_type   = "string"
        path        = "/openbao/policies/kodus-runtime-claim-environment.hcl"
      }
    }
  }

  # Tokens the hub mints for one claim: orphan (no parent to revoke them with),
  # never renewable (the hub sets the TTL once, to the claim's ceiling, and
  # that is the end), no default policy, only one of the two static claim
  # policies, and bound to a runtime-claim-* entity (whose metadata those
  # policies read).
  request "token-role-claim" {
    operation = "update"
    path      = "auth/token/roles/runtime-claim"
    data = {
      orphan                  = true
      renewable               = false
      allowed_policies        = ["kodus-runtime-claim-org", "kodus-runtime-claim-environment"]
      allowed_entity_aliases  = ["runtime-claim-*"]
      token_no_default_policy = true
      token_type              = "service"
      token_num_uses          = 0
      token_explicit_max_ttl  = "6h"
    }
  }

  # The break-glass AppRole (docker/openbao/policies/kodus-runtime-admin.hcl):
  # rotates and revokes the runtime AppRoles' secret ids, revokes tokens by
  # accessor, re-applies the policies on upgrade; reads no secret. Its secret
  # id file is read here once: the operator moves it offline after the first
  # start (scripts/runtime/openbao-admin.sh).
  request "policy-admin" {
    operation = "update"
    path      = "sys/policies/acl/kodus-runtime-admin"
    data = {
      policy = {
        eval_source = "file"
        eval_type   = "string"
        path        = "/openbao/policies/kodus-runtime-admin.hcl"
      }
    }
  }

  request "role-admin" {
    operation = "update"
    path      = "auth/approle/role/kodus-runtime-admin"
    data = {
      token_policies          = ["kodus-runtime-admin"]
      token_no_default_policy = true
      token_ttl               = "15m"
      token_max_ttl           = "1h"
      secret_id_ttl           = "0"
    }
  }

  request "role-admin-id" {
    operation = "update"
    path      = "auth/approle/role/kodus-runtime-admin/role-id"
    data = {
      role_id = {
        eval_source = "file"
        eval_type   = "string"
        path        = "/openbao/secrets/admin-role-id"
      }
    }
  }

  request "role-admin-secret" {
    operation = "update"
    path      = "auth/approle/role/kodus-runtime-admin/custom-secret-id"
    data = {
      secret_id = {
        eval_source = "file"
        eval_type   = "string"
        path        = "/openbao/secrets/admin-secret-id"
      }
    }
  }

  request "role-hub" {
    operation = "update"
    path      = "auth/approle/role/kodus-runtime-hub"
    data = {
      token_policies          = ["kodus-runtime-hub"]
      token_no_default_policy = true
      token_ttl               = "1h"
      token_max_ttl           = "4h"
      secret_id_ttl           = "0"
    }
  }

  request "role-hub-id" {
    operation = "update"
    path      = "auth/approle/role/kodus-runtime-hub/role-id"
    data = {
      role_id = {
        eval_source = "file"
        eval_type   = "string"
        path        = "/openbao/secrets/hub-role-id"
      }
    }
  }

  request "role-hub-secret" {
    operation = "update"
    path      = "auth/approle/role/kodus-runtime-hub/custom-secret-id"
    data = {
      secret_id = {
        eval_source = "file"
        eval_type   = "string"
        path        = "/openbao/secrets/hub-secret-id"
      }
    }
  }
}
