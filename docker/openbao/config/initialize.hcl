# Runs once, on the first start against empty storage (self-initialization,
# https://openbao.org/docs/configuration/self-init/). No root token survives
# it and none is ever printed. The role and secret ids come from files the
# installer (or scripts/runtime/dev-openbao.sh) writes.
#
# Who reads org secrets (docs/runtime/sandbox.md "Secrets: OpenBao"): no
# standing identity. The hub (AppRole kodus-runtime-hub) mints, per claim, a
# short-lived token whose policy reads one org's secrets
# (token role runtime-claim, policy runtime-org-<organizationId>), and the
# cell's injector uses it for that claim only. A dedicated cell (self-hosted,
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

  # Tokens the hub mints for one claim: orphan (no parent to revoke them with),
  # never renewable (the hub sets the TTL once, to the claim's ceiling, and
  # that is the end), no default policy, and only a runtime-org-* policy.
  request "token-role-claim" {
    operation = "update"
    path      = "auth/token/roles/runtime-claim"
    data = {
      orphan                  = true
      renewable               = false
      allowed_policies_glob   = ["runtime-org-*", "runtime-binding-*"]
      token_no_default_policy = true
      token_type              = "service"
      token_num_uses          = 0
      token_explicit_max_ttl  = "6h"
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
