# Runs once, on the first start against empty storage (self-initialization,
# https://openbao.org/docs/configuration/self-init/). No root token survives
# it and none is ever printed. The role and secret ids come from files the
# installer (or scripts/runtime/dev-openbao.sh) writes: api-*, hub-* and
# ops-admin-* (role-id, secret-id). A store that already exists never runs this
# file again: a change to it or to the policies reaches that store through
# scripts/runtime/openbao-apply-roles.sh (as the ops-admin AppRole below).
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
#
# Break-glass: self-initialization leaves no root token and no recovery key, so
# the operator's admin path is the AppRole kodus-runtime-ops-admin (policy
# kodus-runtime-ops-admin: roles, policies and secret id rotation; no secret
# path; it revokes tokens and secret ids by accessor and removes the legacy
# per-org policies). Its secret id comes from a 0600 file the installer
# generates and never prints, in the server's directory only (never where the
# API, hub or worker mount); after this first start OpenBao never reads it
# again, and it is kept offline as the unseal key is. Its tokens last 15 minutes, from the
# addresses in BAO_OPS_ADMIN_CIDRS when set (comma-separated CIDRs).
#
# Keep ONE initialize block: blocks from several files run in reverse order
# (openbao/openbao#3906).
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

  request "mount-deep-scan-transit" {
    operation = "update"
    path      = "sys/mounts/deep-scan-transit"
    data = {
      type        = "transit"
      description = "Deep Scan cloud connection signing keys"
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

  request "policy-ops-admin" {
    operation = "update"
    path      = "sys/policies/acl/kodus-runtime-ops-admin"
    data = {
      policy = {
        eval_source = "file"
        eval_type   = "string"
        path        = "/openbao/policies/kodus-runtime-ops-admin.hcl"
      }
    }
  }

  request "role-ops-admin" {
    operation = "update"
    path      = "auth/approle/role/kodus-runtime-ops-admin"
    data = {
      token_policies          = ["kodus-runtime-ops-admin"]
      token_no_default_policy = true
      token_ttl               = "15m"
      token_max_ttl           = "15m"
      token_type              = "service"
      secret_id_ttl           = "0"
      secret_id_bound_cidrs = {
        eval_source = "env"
        eval_type   = "string"
        env_var     = "BAO_OPS_ADMIN_CIDRS"
      }
      token_bound_cidrs = {
        eval_source = "env"
        eval_type   = "string"
        env_var     = "BAO_OPS_ADMIN_CIDRS"
      }
    }
  }

  request "role-ops-admin-id" {
    operation = "update"
    path      = "auth/approle/role/kodus-runtime-ops-admin/role-id"
    data = {
      role_id = {
        eval_source = "file"
        eval_type   = "string"
        path        = "/openbao/secrets/ops-admin-role-id"
      }
    }
  }

  request "role-ops-admin-secret" {
    operation = "update"
    path      = "auth/approle/role/kodus-runtime-ops-admin/custom-secret-id"
    data = {
      secret_id = {
        eval_source = "file"
        eval_type   = "string"
        path        = "/openbao/secrets/ops-admin-secret-id"
      }
    }
  }

  # Deep Scan (API and worker): signs cloud connections' assertions with
  # transit keys, and nothing else (docker/openbao/policies/kodus-deep-scan.hcl).
  request "policy-deep-scan" {
    operation = "update"
    path      = "sys/policies/acl/kodus-deep-scan"
    data = {
      policy = {
        eval_source = "file"
        eval_type   = "string"
        path        = "/openbao/policies/kodus-deep-scan.hcl"
      }
    }
  }

  request "role-deep-scan" {
    operation = "update"
    path      = "auth/approle/role/kodus-deep-scan"
    data = {
      token_policies          = ["kodus-deep-scan"]
      token_no_default_policy = true
      token_ttl               = "1h"
      token_max_ttl           = "4h"
      secret_id_ttl           = "0"
    }
  }

  request "role-deep-scan-id" {
    operation = "update"
    path      = "auth/approle/role/kodus-deep-scan/role-id"
    data = {
      role_id = {
        eval_source = "file"
        eval_type   = "string"
        path        = "/openbao/secrets/deep-scan-role-id"
      }
    }
  }

  request "role-deep-scan-secret" {
    operation = "update"
    path      = "auth/approle/role/kodus-deep-scan/custom-secret-id"
    data = {
      secret_id = {
        eval_source = "file"
        eval_type   = "string"
        path        = "/openbao/secrets/deep-scan-secret-id"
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

  # One version per secret: a replaced value (or a narrowed host list) is not kept behind the new one. Late, and
  # allowed to fail: a KV v2 mount answers "invalid request" until its upgrade ends (a moment after mount-kv), and
  # a first start must not fail on that. scripts/runtime/openbao-apply-roles.sh sets the same and says if it did not.
  request "kv-versions" {
    operation     = "update"
    path          = "runtime-kv/config"
    allow_failure = true
    data = {
      max_versions = 1
    }
  }

  # The hub's login stays the last request: a hub login that works means the whole init ran.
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
