# Code sandbox on the cell

> Status (checked against code 2026-12-07): partial. `SANDBOX_PROVIDER=runtime` serves the Runtime's sandbox per org (released AND licensed), the rest on the fallback (Selection below). Steps 1-3 (runtime-sandbox provider, blank-sandbox pool, OpenBao placeholder secrets) are built; step 4 (checkpoint/restore in the pool) is covered by isolation-p3-snapshots.md for microVMs only, step 5 (installer) lives in another repository.

> The isolation backends (gVisor and Firecracker), the contracts, the topologies and the test plan that this sandbox
> grows into are in [isolation-architecture.md](isolation-architecture.md). The steps below are its phase P0.

Plan of 2026-11-12 for §9e: Kody and custom agents run code in an isolated sandbox in Kodus Cloud and in
self-hosted, on the same cell the Runtime uses. Terms are in [glossary.md](glossary.md).

## Why

- `ISandboxProvider` (`libs/sandbox/domain/contracts/sandbox.provider.ts`) has three providers: `e2b` (Cloud), `local`
  and `null`. Self-hosted runs `local`: commands run in the worker's own container with dropped privileges. There is
  no isolation boundary between the agent's code and Kodus.
- E2B is a third-party service and key; self-hosted ships nothing that needs one (ADR-048).
- The cell already has the boundary and the controls a sandbox needs: gVisor, claims with a lease and a hard ceiling,
  the reaper, egress allow-list with admin approval, the credential injector, fresh repo tokens, exec through the
  observer, MCP `env_exec`/`env_fix` with audit.

## What a sandbox needs, and what the cell has

| Concept | Meaning | Cell today | Plan |
|---|---|---|---|
| Isolation boundary | The agent's code never reaches the host kernel | ✅ gVisor (`runsc`), never `runc` | Keep; a microVM driver is a later option for hosts with `/dev/kvm` |
| Prepared image | Tools built once, reused | ✅ bake for environments | A tool image (git, ripgrep, node, python, the review's tools) |
| Fast start | A sandbox ready in about a second | ✅ warm pool for Runs; 🟡 blank sandbox pool | Measured under runsc |
| Process and file API | Run a command; read, write, list, stat files | ✅ guest agent (steps 1–2 below) | — |
| Lifecycle | Timeout, automatic end, nothing forgotten | ✅ lease, ceiling, reaper; consumer `sandbox` | — |
| Controlled egress | Only allowed hosts | ✅ proxy SNI+IP, resolver | Allow-list per sandbox (agent or task), on top of the org's |
| Secret outside the machine | The real value never enters | ✅ OpenBao, placeholder per claim, injector swap (below) | Installer and Cloud KMS plugin |
| Memory snapshot | Resume a running machine in milliseconds | ❌ spike only (Postgres 0.14 s vs 1.8 s) | `runsc checkpoint`/`restore` in the pool |
| Pause and resume | A long agent session stops and comes back where it was | ❌ | Idle session checkpointed to disk, restored on the next call |

Where this goes beyond hosted sandboxes: the secret never enters the machine; egress needs an admin's approval and is
recorded; the snapshot is per repository, made by the setup with the repo cloned and dependencies installed, so nobody
writes a template; it runs on any host with Docker, self-hosted included, without a third-party key.

## Secrets: OpenBao

OpenBao (MPL-2.0, Linux Foundation, Vault-compatible API) is the store in Kodus Cloud and in self-hosted. It runs as a
separate, unmodified service; the injector talks to it over HTTP through its `Vault` interface
(`apps/runtime-cell/internal/injector/injector.go:56`). The admin writes secrets through the Kodus screen; Kodus writes
them to OpenBao; a value never returns to a screen or a log.

- Storage: the Postgres Kodus already ships, database `kodus_openbao` with its own role
  (`docker/openbao/create-database.sql`), so its backup covers the vault.
- Unseal: OpenBao 2.7 builds in only `static` and `transit`; the cloud KMS seals (`awskms`, `gcpckms`, `azurekeyvault`,
  `ocikms`, `alicloudkms`) left the binary in v2.7.0 and are KMS plugins now
  ([seal stanza](https://openbao.org/docs/configuration/seal/),
  [deprecations](https://openbao.org/community/deprecation/)). Self-hosted default: `static`, a 32-byte key the
  installer generates and keeps outside the database
  ([static seal](https://openbao.org/docs/configuration/seal/static/)); losing it loses the vault, so it goes in the
  customer's own backup, apart from Postgres. Kodus Cloud: the `awskms` seal through the kms-aws v0.1.1 plugin, baked
  into the image `docker/openbao/Dockerfile` (checksum pinned, nothing downloaded at start), with the AWS KMS key of the
  deployment. The seal is its own config file: `docker/openbao/seal/static.hcl` or `awskms.hcl`.
- HA: `postgresql` storage with `ha_enabled`; a standby node on the same database takes over when the active one
  stops. One node works as is.
- Transport: TLS always; with `docker/openbao/listener/mtls.hcl` (Cloud) a client certificate is required too: the
  cell's identity (injector, agent), and a separate client CA for the API and the hub. Cells reach the Cloud store
  through the hub's vault relay (`apps/runtime/src/hub/gateway/vault-relay.ts`): with `RUNTIME_OPENBAO_RELAY=on` the hub
  accepts `/cells/vault` on its mTLS gateway from an authenticated cell, only while that cell holds a live claim the hub
  minted an OpenBao token for (`runtime_claims.secrets_at`, migration 80, readable by any replica), and pipes binary
  frames to `RUNTIME_OPENBAO_ADDR`'s host and port and nowhere else (a destination in the request is ignored). The cell
  (injector `-openbao-via-hub`, agent `RUNTIME_OPENBAO_VIA_HUB`) opens one WebSocket per TCP connection and runs its own
  TLS to OpenBao inside, client certificate included, so the hub handles ciphertext only. Per stream: 1 MiB both ways,
  60 s, 64 KiB frames; logs `vault.relay.refused` / `vault.relay.closed` with the cell, bytes, duration and reason, never
  a payload. Hello feature `vaultRelay`. A fleet host is told of it at enrollment: with the relay on, `runtime-fleet`
  (`RUNTIME_OPENBAO_RELAY`, `RUNTIME_OPENBAO_ADDR`, `RUNTIME_OPENBAO_CA_FILE`) adds the address and the CA, both public, to
  the bootstrap, and the agent reads through the hub it registered with (`apps/runtime-cell/cmd/cell/vault_file.go`); a cell
  base from before it refuses that bootstrap, so the base goes first. OpenBao is never given a public address.
- Bootstrap: [self-initialization](https://openbao.org/docs/configuration/self-init/) on the first start
  (`docker/openbao/config/initialize.hcl`): KV v2 at `runtime-kv`, the API's and the hub's policies and AppRoles, the
  two claim policies, the token role `runtime-claim`, and the break-glass `ops-admin` AppRole. No root token survives
  it, none is ever printed, and it makes no recovery keys. It never runs again on an existing store: `ops-admin`
  (15-minute tokens, optionally bound to `BAO_OPS_ADMIN_CIDRS`, no secret path) is how an operator changes one
  ("Operating OpenBao" below). Operating it (files, health, backup, rotation, what is still open):
  [self-hosted.md](self-hosted.md) "OpenBao: operate it".
- Layout: `runtime-kv/data/orgs/<organizationId>/secrets/<secretId>`, the record
  `{value, hosts, organizationId, secretId}`. The injector refuses any other shape, an org or id that is not the
  path's, a value that would break a header, and a host not in `hosts`.
- Who reads (`docker/openbao/policies/`): no standing identity of a cell. The API (`kodus-runtime-api`) has create,
  update, patch on the data path and delete on the metadata path, and no read anywhere: it cannot read a value back.
  Environment credentials (`runtime-kv/data/runtime/<org>/<environment>/<ref>-v<N>`) it creates, destroys (metadata
  delete) and lists by name only (the org's environments and their keys, for the purge). A rotation or a removed
  binding destroys the superseded credential once the change is committed, so a claim pinned to it reads nothing
  after; the org's purge destroys every one OpenBao holds, named by a binding row or not (`purgeEnvironments`; a
  failure answers 503 and a second run finishes).
  The hub (`kodus-runtime-hub` AppRole) reads no secret and writes no policy: it may create or tag an identity entity
  named `runtime-claim-*` with metadata only (`allowed_parameters` refuses `policies`, `disabled`, `id` and anything
  else), alias such an entity on the token mount only (`mount_accessor` `auth_token_*`), read a claim entity back, list
  the auth mounts (`sys/auth`, for the token mount's accessor), create tokens through the role `runtime-claim`, and
  revoke or look up a token by its accessor. For each claim that carries secrets the hub binds the token to the entity
  `runtime-claim-org-<organizationId>` (metadata `org`) and gives it the static policy `kodus-runtime-claim-org`: read
  on `runtime-kv/data/orgs/{{identity.entity.metadata.org}}/secrets/+`. Environment credentials go to the entity
  `runtime-claim-env-<sha256 of org, environment, pinned refs>` (metadata `org`, `env`, `ref_0`..`ref_59`) under
  `kodus-runtime-claim-environment`, one read path per slot, so the token reads exactly the pinned versions; a claim
  with more than 60 pinned credentials is refused (`binding_refs_too_many`, OpenBao keeps at most 64 metadata pairs on
  an entity). OpenBao refuses a templated value that contains `/`, so each value names one path segment. The token
  role makes the token an orphan, not renewable, with no default policy and unlimited uses, and allows only those two
  policies and `runtime-claim-*` aliases (`allowed_policies`, `allowed_entity_aliases`); the hub sets its TTL to the
  claim's ceiling (`hardExpiresAt`, the pool's `perRun.maxRunMinutes` for a Run) plus five minutes, never past the
  role's six hours. A stolen hub credential therefore reads what a claim could (any org's Runtime secrets) and cannot
  grant anything else: no policy write, no entity policy, no other mount. OpenBao itself refuses the rest: a token for
  org A gets 403 on org B's path, on an org whose id merely starts with A's, and on any write, list, mint, renew or
  policy read, and the hub's policy writes and out-of-role mints get 403 (`TestOpenBaoAsShippedHoldsOrgSecretsForTheInjector`,
  `claim-secret-tokens.integration.spec.ts`; statically `apps/runtime/src/hub/claims/openbao-policies.spec.ts`). The
  policies hard-code the mount `runtime-kv` (`RUNTIME_OPENBAO_MOUNT` must stay `runtime-kv` with the shipped files).
- A dedicated cell (self-hosted, or one org's own cell) may instead keep a static AppRole for its injector, narrowed to
  its own organization id (`docker/openbao/policies/kodus-runtime-injector-dedicated.hcl.example`; the injector's
  `-openbao-role-id-file` and `-openbao-secret-id-file`). The shared store has no such AppRole.
- A customer with its own Vault or OpenBao points the injector at it (`-openbao-addr`, same layout and policy).

How a secret reaches a request, and only that request:

1. The admin writes name, allowed hosts and value on the Runtime settings screen ("Secrets"). The API
   (`/runtime/secrets`, org owner only) writes the value to OpenBao and keeps name, hosts, who and when in the product
   Postgres (`runtime_secrets`), with every change in `runtime_secret_audit`. No answer or log carries the value.
   When OpenBao refuses or cannot be reached, nothing is kept, the API answers 503 and logs
   `runtime.secrets.vault_unavailable` (operation, org, fixed cause); a request that hit a connection error, 5xx or
   429 is first sent again for about 16 s, to ride out a restart or a failover (the environment credential write,
   check-and-set 0, only when OpenBao never got it).
2. The hub reads the org's secret references from the product Postgres (`runtime_secrets`: id, name, hosts; the
   role `kodus_runtime_secrets_reader` may read those columns and nothing else,
   `scripts/runtime/runtime-secrets-reader-grants.sql`, `RUNTIME_PRODUCT_SECRETS_READ_URL`) and sends them in
   `claim.acquire` and `sandbox.acquire` `secrets: [{id, name, hosts}]` (at most 100), only to a cell whose hello
   names the feature `secrets` (a cell advertises it only when it pushes egress policies). With them goes
   `secretsToken`, the token minted for that claim (above), only to a cell whose hello names `secretToken` and only
   with secrets: a cell without that feature gets the secrets alone (a dedicated cell reads with its static
   AppRole), and when the hub cannot mint (OpenBao unreachable) the claim starts with no secrets and the hub logs
   `claim.secrets.token_unminted`. An environment credential's token (`bindingToken`, policy
   `kodus-runtime-claim-environment`) that cannot be minted fails the claim instead, reason `secret_token_unminted`
   (detail: the minter's code), log `claim.bindings.token_unminted`; nothing reaches the cell. The hub records the
   token's accessor (never the token) with the claim
   (`runtime.runtime_claim_token_accessors`, migration 76; a mint whose accessor cannot be recorded revokes the token
   and the claim starts without it), and any replica revokes it when the claim leaves its live states
   (`claim.secrets.token_unrevoked` when that fails: the row stays). At start, then every
   `RUNTIME_OPENBAO_CLAIM_TOKEN_SWEEP_SECONDS` (default 300), the hub revokes the tokens of claims that ended, or
   vanished, while no replica could (`claim.secrets.tokens_swept`) and drops the rows of expired tokens; a mint whose
   claim ended while the token was created revokes it at once (`claim_ended`). The TTL stays the backstop. No token is ever logged. Never to the PR side of a
   fork, nor of a pull request a bot account opened (Dependabot, Renovate, a GitHub App: code nobody in the org
   reviewed; the product reads the author from the Git API and the worker marks the claim `forkPullRequest`, Run and
   suite shards alike, with no maintainer approval asked); to a sandbox only when its caller opens it with `secrets: true` (a review sandbox holds any PR's code).
   For a claim, the cell gives each secret a placeholder: `kph_` and 32 base32 characters (160 random bits,
   `policy.NewPlaceholder`), new per claim (`internal/agent/org_secrets.go`). The machine gets the placeholder in the
   env var named after the secret: every compose service's environment (Run sides and setups) and every sandbox
   exec's env. The signed claim policy carries `secrets: [{id, placeholder, hosts}]` (`agent.PolicySpec`);
   `policy.Build` puts those hosts on the allowlist and on `credentialHosts`. The agent takes `secretsToken` out of the
   acquire (the claim's record never holds it) and signs it into the policy it pushes to the injector alone
   (`policy.ClaimPolicy.SecretToken`, a type that prints as redacted; the proxy and the resolver get the policy
   without it); a policy with no secret left, a sealed one or a malformed token carries none, and the token is gone
   from the injector with the claim's policy. A host the platform denies is dropped,
   and a secret left with no host is not handed to the claim at all (logged `claim.secrets.dropped`).
   Naming: the env var is the secret's name (`^[A-Z][A-Z0-9_]{0,63}$`; the id is the name in lower case, so two
   secrets of an org never collide). A name the machine's tooling owns (`PATH`, `HOME`, the proxy and TLS variables,
   `LD_*`, `KODUS_*`, `KODY_*`, `RUNTIME_*`) is refused by the API and dropped again by the cell. In a compose service
   the secret replaces what the compose file or the recipe set under the same name, and the canary env is set after
   it. In a sandbox exec the caller's own env wins over a secret of the same name. Build steps (`RUN` in a
   Dockerfile) get no secret.
3. A credentialed host goes to the injector, which terminates the machine's TLS with the cell CA, as it already did
   for credentials. The machines of a claim with secrets trust that CA through the files the cell mounts in them
   ("The machine trusts the injector" below). In plaintext it swaps a placeholder of a secret allowed for
   that host for the value read from OpenBao (no cache) with that claim's token (`injector.WithClaimToken`; it never
   falls back to a static identity once a claim has a token, and a claim with neither is refused
   `no_claim_token`), in any header, Authorization Bearer and Basic included, and
   goes on over its own verified TLS to the address the proxy validated. The URI and the body are sent as written.
   A request to a host with a readable secret goes out without `Range` and `If-Range`, and a `206` from it is refused
   (502): the mask matches a whole value, never a piece of one.
4. A placeholder of a secret not allowed for that host, or a real value the machine should never have known, raises
   `credential_exfiltration` and the request stops. A deleted secret, or one whose host was removed, is refused on
   the next request.
5. Over plain HTTP the proxy reads the request head and refuses one carrying a placeholder (`placeholder_leak` on the
   egress feed). It also raises it on its own alert feed (`GET /v1/alerts` on the proxy's control port, the
   injector's format); the cell agent watches both feeds, and either one makes the claim `compromised` with a
   `security_violation` blocker whose signature is the alert kind, as a canary or an injector alert does. The cell
   takes no work while either feed is unproven. Over TLS to a host without a secret the proxy only reads the SNI
   (ADR-040) and does not see the request: a placeholder there is not swapped and not seen, and it is worthless
   outside the claim.

Stored: credentials a machine uses outward on the customer's behalf, each bound to an org and its allowed hosts.

- Private package registries (npm, GitHub Packages, Artifactory, internal PyPI).
- Private image registries (ECR, GHCR, Harbor).
- External APIs the app or the agent calls (a test payment key, a tracker token for a custom agent).
- Test credentials of the app itself (a test account, a staging token).

Not stored:

- Git tokens: short-lived, minted per setup or Run by the GitHub App.
- LLM keys (BYOK): model calls run in the worker, outside the machine; BYOK is unchanged.
- Secrets the app needs to boot (`JWT_SECRET`, the local database password): they are visible inside the machine, so
  they must be fake and generated per Run.
- Canaries: generated per Run and discarded.
- The product's existing integrations: unchanged until an agent needs one inside a sandbox.

Later, optionally: OpenBao's PKI engine could issue cell certificates and keep the CA key.

### Operating OpenBao

Self-initialization leaves no root token and no recovery keys, so the one break-glass identity is the AppRole
`kodus-runtime-ops-admin` (`docker/openbao/policies/kodus-runtime-ops-admin.hcl`), created at the first start from
`ops-admin-role-id` and `ops-admin-secret-id` in the server's secrets directory. After that first start the operator
moves `ops-admin-secret-id` offline, next to the unseal key; OpenBao never reads it again. Its tokens last 15 minutes
and, with `BAO_OPS_ADMIN_CIDRS`, log in only from those addresses. Its policy names no secret path (nothing on
`runtime-kv` or `identity`; sudo only to enable the AppRole auth method), and it cannot rewrite its own policy or role,
but it may rotate and destroy the secret ids of `kodus-runtime-api`, `kodus-runtime-hub` and its own, change the API's
and the hub's roles, rewrite their policies and the two claim policies and the `runtime-claim` token role, delete the
legacy `runtime-org-*`/`runtime-binding-*` policies and the shared injector AppRole, and revoke a token by accessor.
Because it can rewrite the hub's policy, whoever holds it can reach every org's secrets: keep it offline and rotate it
after each use. In dev, `scripts/runtime/dev-openbao.sh` writes it to `.runtime-openbao/`, the directory only the
OpenBao containers mount, never to `.runtime-certs/`, which the API, hub and worker mount. Both directories sit in the
checkout, which every dev service mounts as its code: the compose files cover them there with an empty tmpfs, so a
service reads only the mounts that name them (`/certs`; `/openbao-hub` in the hub alone).

The operator scripts take `<https://addr:8200> <ca.pem>` and log in as ops-admin from `BAO_OPS_ADMIN_DIR` (or use an
admin token in `BAO_TOKEN`); they print no token or secret id, and revoke their own token when they end:

| Situation | Command |
| --- | --- |
| After every upgrade (new policies, token role), or a store still on the per-org model | `openbao-apply-roles.sh <addr> <ca> [ids-dir] [policies-dir]` |
| A hub or API secret id leaked, or routine rotation | `openbao-rotate-secret-id.sh <addr> <ca> hub <ids-dir> start`, deploy `hub-secret-id.new` as `RUNTIME_OPENBAO_SECRET_ID_FILE` and restart, then `... hub <ids-dir> finish` |
| One secret id leaked and its accessor is known | `openbao-revoke.sh <addr> <ca> secret-id <api\|hub\|ops-admin> <accessor>` |
| A token leaked (a claim token, a hub or API session) | `openbao-revoke.sh <addr> <ca> token <accessor>` (the audit log names accessors) |
| After using ops-admin | `openbao-rotate-secret-id.sh <addr> <ca> ops-admin <dir> start`, then `finish` with the new file in place |

The secrets mount keeps one version per secret (`runtime-kv/config`, `max_versions: 1`), so a value an owner replaced, or
the host list before it was narrowed, is gone at that secret's next write instead of staying readable as an earlier
version. A new store gets it from the self-initialization (a late request that is allowed to fail: a KV v2 mount refuses
requests for a moment after it is mounted) and `openbao-apply-roles.sh` sets it again as ops-admin. A store initialized
before the ops-admin policy named `runtime-kv/config` answers that script 403: the script says so and applies the rest,
and that store keeps OpenBao's 10 versions per secret (its ops-admin policy is set at the first start and nothing changes it).

`openbao-apply-roles.sh` brings a store on the old per-org model to the current one (static claim policies, the token
role's glob emptied, the `runtime-org-*`/`runtime-binding-*` policies removed). ops-admin cannot widen its own policy:
a store whose `ops-admin` policy predates the static claim policies (it cannot write `kodus-runtime-claim-*` nor list
policies) runs the script once with an admin token in `BAO_TOKEN`, or is re-created. A store with neither an
`ops-admin` AppRole nor any root or recovery key cannot be migrated in place. Re-create it: stop OpenBao, drop and
re-create the `kodus_openbao` database (`docker/openbao/create-database.sql`), write the six AppRole files, start it,
and have each org owner enter the Runtime secrets again (the product keeps only names and hosts). Proven on a real
OpenBao: `libs/runtime/api/__tests__/openbao-ops-admin.integration.spec.ts` and the `dockersmoke` tests
`TestApplyRolesOnAnExistingStore` and `TestOpsAdmin*` (`apps/runtime-cell/internal/testopenbao`).

The hub refuses to start on a store still on that old per-org model: at start it reads a claim entity
(`identity/entity/name/runtime-claim-preflight`, 404 expected) and the auth mounts (`sys/auth`), and a 403 on either
stops it with an error naming this section and `scripts/runtime/openbao-apply-roles.sh`, instead of starting
every claim with no secrets. An OpenBao it cannot reach at start is only logged (`claim.secrets.model_unchecked`), and
the first mint checks again; a mint on an old store fails with `openbao_old_claim_model`. With `RUNTIME_OPENBAO_ADDR`
unset the hub contacts no OpenBao and claims carry no secrets token, as before.

## Steps

| # | Delivers | Estimate |
|---|---|---|
| 1 | `runtime-sandbox` provider in `libs/sandbox` on a `sandbox` claim; file API through the hub; tool image. Unblocks the review and custom agents in self-hosted | 3–5 days. ✅ run on the dev gVisor cell 20/11: the provider (kernel `4.19.0-gvisor`, uid 1000, privileges dropped; create with a clone 2.7–3.1 s, a command about 0.36 s, release about 0.28 s) and a real code review from a PR comment (`type=runtime`, ready in 3.7 s with a private clone, commands, reads and writes in the sandbox, released when the review ended). Custom agents take the same `CreateSandboxStage`; a custom agent with `tools.cli` still needs E2B (`custom-agent-cli.provisioner.ts`, the provider refuses `asRoot`) |
| 2 | Pool of blank sandboxes: create in about a second | 2–3 days. ✅ measured under runsc 20/11 with `-sandbox-pool 1`: every create took the pooled machine, refilled in about 0.7 s; create with a clone fell from 2.7–3.1 s to 2.2 s (the rest is the clone and the privilege check). A pool above 1 leaves a 14.7 GB cell no room for a 12 GB Run claim |
| 3 | OpenBao operated in Cloud and in the installer; placeholder secrets through the injector; the Kodus screen for secrets | 3–4 days. 🟡 built 12/11: dev compose, policies, API, screen, injector swap, the claim handoff (hub → cell → env and policy), `placeholder_leak` as a security event; proven from the API to the allowed host on a real OpenBao (below). 13/11: the machines of a claim with secrets trust the injector's CA. Left: Cloud's KMS plugin, build-time secrets, Java's truststore |
| 4 | Checkpoint/restore in the pool; pause and resume of sessions. Least certain: network and open files on restore | 4–6 days |
| 5 | A cell installable in self-hosted (kodus-installer: Docker with `runsc` and the cell container next to Kodus) | In parallel; the largest unknown on the customer side |

Estimates are rough and assume agents in parallel.

## Steps 1 and 2 as built (12/11)

```mermaid
sequenceDiagram
    participant P as runtime-sandbox provider (Kodus worker)
    participant W as runtime-worker listener /sandbox/*
    participant H as hub (internal)
    participant C as cell agent
    participant G as guest agent (in the machine)
    P->>W: open {org, sandboxId, egressAllow: [git host]} (signed)
    W->>H: POST cells/:cell/sandbox
    H->>C: sandbox.acquire {org, ceilings, hosts: org approvals + git host}
    C->>C: blank pool sandbox, or network + tool container
    C->>G: stream (docker exec -i today, vsock later), first stat
    C-->>H: claim.ready
    P->>W: op {exec git fetch, env GIT_AUTH_HEADER}
    W->>H: POST claims/:id/sandbox-op (audited per org)
    H->>C: sandbox.op
    C->>G: sandbox.op (same frame)
    G-->>C: guest.result
    C-->>H: step.result {sandbox}
```

- **Claim.** Consumer `sandbox` (`CLAIM_CONSUMERS`), lease 30 min, ceiling 45 min, ready wait 2 min. The hub sends
  `sandbox.acquire` (no repository, no recipe, no Run) only to a cell whose hello names the feature `sandbox`; the cell
  answers claim.ready or claim.failed like any claim, and renew, release, the lease, the sweep, the reaper and machine
  minutes are the claim's. A `claim.acquire` of consumer `sandbox` is refused. Probes, exec, resets and browser frames
  are refused on a sandbox claim; `sandbox.op` is refused on any other.
- **Code.** Not the cell's tarball: the review needs git history (`origin/<base>`, `git show`, submodules). The
  provider runs the E2B provider's shallow fetch inside the sandbox with the auth header in that command's env only,
  then the base branch and the shared submodule fetch. The guest agent masks every env value of 8+ characters in
  what a command prints.
- **Egress.** The claim's allow-list is the hosts approved for sandboxes (environment `sandbox`, never another
  environment's: G5 in `egress-allowlist.md`) plus the clone's git host, on top of the cell's base list; the platform
  deny list still applies.
- **Guest agent.** `cmd/kody-guest` (`internal/guest`) runs inside the machine and serves `sandbox.op` frames on a byte
  stream: length-prefixed protocol frames, the wire format in `libs/runtime/protocol/sandbox.ts`, fixtures shared by
  TS and Go (`fixtures/sandbox-*.json`, `guest-result-*.json`). Ops: `exec`, `read`, `write`, `list`, `stat`,
  `remove`. Every path is opened one segment at a time with `O_NOFOLLOW` from the root (`/workspace`), so no
  symlink, committed or made a moment ago, takes an op out of it; a fifo is refused, never waited on. Bounds: 512 KiB
  per read or write, 192 KiB stdout and 32 KiB stderr per exec, 5,000 list entries, 16 ops at once per stream; the
  frame is trimmed to fit 1 MiB. A command past its timeout is killed with its process group.
- **Machine (docker-gvisor).** One container of the tool image (`apps/runtime-cell/sandbox-image/Dockerfile`: git,
  ripgrep, ast-grep, betterleaks, osv-scanner, kodus-graph, node, python3; no set-id file) under the cell's runtime on
  the claim network: read-only root, user 1000, `--cap-drop ALL`, `no-new-privileges`, memory and CPU of the claim,
  `/workspace` (half the memory) and `/tmp` (512 MiB) as tmpfs in the sandbox's own memory, never a host directory.
  `dockercli.SandboxArgs`, `dockergvisor.CreateSandbox`, `DialGuest` (new files; one field in `dockergvisor.Config`).
  Flags: `-gvisor-sandbox-image`, `-sandbox-pool`, `-sandbox-memory-mb` and `-sandbox-cpus` (the size of a sandbox
  that asks none, 2048 MB and 2 CPUs by default, never the cell's Run size). Since P1 the driver asks the isolation backend for the container and
  the guest stream (`isolation/gvisor`, [isolation-architecture.md](isolation-architecture.md) "P1 as built").
- **Provider.** `runtime-sandbox` keeps the review's behaviours: `read` goes through the guest agent's no-follow read;
  `grep`, `listDir`, `exec` are the E2B provider's commands; `run` returns output up to 5 MiB (a large one is written
  to `/workspace/.kody-run` and read back); `privilegesDropped` is checked (not root, `NoNewPrivs: 1`, no set-id
  file); `asRoot` is refused, so custom-agent CLIs do not install there yet. Its lease is renewed every 10 minutes
  and released on cleanup; the lease manager and its reaper end a `runtime:<org>:<uuid>` sandbox at once, as a local
  one, never through E2B. `CreateSandboxParams.organizationId` is new and set by the four callers.
- **Selection.** `SANDBOX_PROVIDER` = `null` | `local` | `e2b` | `runtime`, else `auto`: E2B when `API_E2B_KEY` is
  set, else `local`. `auto` never picks `runtime`. `SANDBOX_PROVIDER=runtime` (with `API_RUNTIME_SANDBOX_URL` or
  `API_RUNTIME_ENV_SESSION_URL`, and `API_RUNTIME_SECRET_SEAL_KEY`) gives the Runtime's sandbox only to the organizations the
  Runtime is released AND licensed to ([licensing.md](licensing.md)); every other organization gets what `auto` would
  pick (E2B with `API_E2B_KEY`, else local). `RuntimeRoutedSandboxProvider`
  (`libs/sandbox/infrastructure/providers/runtime-routed-sandbox.provider.ts`) asks `RUNTIME_RELEASE_GATE` once per
  sandbox create, for `CreateSandboxParams.organizationId`; the gate keeps its answers per org for 5 minutes, and no
  command asks it. A sandbox stays on the provider it was created on for its whole life (its instance runs its own
  commands). Fails closed to the fallback, never to the Runtime: no organization, a gate that says no, throws or takes
  more than 5 s, or a Runtime that is not configured. A Runtime create that fails (cell full, cell down) stays a
  failure for the lease manager's retries and capacity waits; it does not move to the fallback. The gate is bound once,
  in `libs/runtime/api/runtime-release-gate.module.ts`, which `SandboxModule` imports (not the Runtime API module, whose
  graph leads back to the sandbox).
- **Audit.** The hub writes one row per op to `runtime.runtime_sandbox_audit` (migration 22, kept 30 days): org,
  claim, op, the command redacted or the path, outcome, exit code, bytes, duration. Never output, content or env.
- **Size.** A sandbox that asks no size runs at the cell's sandbox size (`-sandbox-memory-mb`, `-sandbox-cpus`,
  announced in hello `capabilities.sandboxSize`); a caller may ask a larger one, up to the cell's maximum
  (`-gvisor-mem-max`, `-gvisor-cpus-max`). The cell and the hub count it at its whole memory from boot to release (it
  builds nothing, so it has no ready size). The hub admits a sandbox that asks none at the cell's `sandboxSize`, else at
  `RUNTIME_SANDBOX_MEMORY_MB` (2048) for a cell that names none.
- **Capacity.** A sandbox never waits in the hub's line (`apps/runtime/src/hub/claims/cell-memory.ts`). When it does
  not fit, or a Run or setup claim is waiting for the cell, it is refused at once: `resources/no_capacity` with what
  it needs and what is free. Its caller opens a new sandbox later. Every open is a new claim id, so a waiter would
  never be asked for again and would only block the claims behind it until `WAITER_TTL_MS` (60 s). A sandbox never
  goes ahead of a waiting claim either, so the order of Run and setup claims stays the same.
- **Pool.** The cell keeps `-sandbox-pool` blank sandboxes (role pool, org `kodus-sandbox-pool`, 2 h ceiling,
  replaced after 50 min) of the sandbox size, with their guest agent already answering. A `sandbox.acquire` of that
  size (or of none) takes one; its memory passes to the claim at the same figure. It joins that claim's lease, is
  destroyed on its release and never returns to the pool, so no two claims, orgs or sessions share one.

Measured on a laptop (no gVisor): the tool container plus the guest agent's first answer in 0.9–1.7 s (Docker,
runc); provider → worker → hub → Go cell → guest, with a git clone of a small PR, base branch and checks, in 0.3 s
(fake driver, no container). Not measured: runsc on a cell, with and without the pool.

The tool image builds with `docker buildx bake runtime-sandbox` (`docker-bake.hcl`, both platforms; in the
`runtime` group). Blank sandboxes count in the cell's memory admission: each at the default size's ready figure
under its pool id, so the pool makes only what fits and gives way to claims; a claim that takes one is counted for it
from then on (`sandboxPool.Mem`, `countSandbox`). A sandbox claim is counted at its ready size, never its build size.

## Step 3: the claim handoff as built (12/11)

```mermaid
sequenceDiagram
    participant A as API /runtime/secrets
    participant B as OpenBao
    participant P as product Postgres
    participant H as hub
    participant C as cell agent
    participant M as machine
    participant X as proxy + injector
    A->>B: value + hosts (API AppRole, write-only)
    A->>P: runtime_secrets (id, name, hosts, who, when)
    H->>P: SELECT id, name, hosts (kodus_runtime_secrets_reader)
    H->>C: claim.acquire / sandbox.acquire secrets [{id, name, hosts}]
    C->>C: placeholder per secret per claim; drop denied hosts and reserved names
    C->>M: env NAME=kph_... (compose services, sandbox execs)
    C->>X: signed policy secrets [{id, placeholder, hosts}]
    M->>X: request to an allowed host with the placeholder
    X->>B: read the value (injector AppRole, no cache)
    X-->>X: swap, send over verified TLS; mask the value in the answer
    X-->>C: alerts: credential_exfiltration (injector), placeholder_leak (proxy)
    C-->>H: blocked security_violation; the claim is compromised
```

Proven by `libs/runtime/api/__tests__/org-secret-to-cell.integration.spec.ts`: the API's use case writes the secret
to a real OpenBao and to a throwaway product database; the hub's reader, as the role the grants script makes, gets
the reference and is refused every other column; the Go half (`internal/agent/org_secrets_smoke_test.go`, the real
agent with fake sandboxes, the in-process proxy and injector) gives a sandbox the placeholder, a `curl` there reaches
the secret's host, which receives the value the API wrote; the machine's env and what it reads back never hold the
value; the same placeholder over plain HTTP compromises the claim through the proxy's feed. The Go half also runs
alone (`go test -tags dockersmoke`), starting its own OpenBao.

Left for later:

- Step 1 on a real cell: the egress allow-list end to end (a host off the list refused), latency under runsc.
- Reuse of one sandbox across the review's passes (the lease manager's joiner path is E2B-only; a runtime sandbox
  joiner gets no sandbox, as a local one does today).
- Custom-agent CLIs that need the network or a secret when they run (see "Custom-agent CLIs" below).
- The pool's size is not per org.
- A secret during a build (`RUN npm install` from a private registry): build steps get no secret yet.
- The review provider does not open its sandbox with `secrets: true`; a custom agent that needs one will.
- Steps 3–5 of the table above.

### Custom-agent CLIs (`tools.cli`) on the runtime sandbox

- **What runs.** A CLI whose install is a pinned npm, pnpm, pip, pipx or uv command, with no `allowedDomains` and no
  secrets. It installs as the sandbox user into `/workspace/.kcli/<id>` (npm prefix, pip user base) during
  `createSandboxWithRepo`, after the checkout and before `seal`. The sandbox is opened with `egressAllow` = git host +
  the registry hosts of those installers (`registry.npmjs.org`; `pypi.org`, `files.pythonhosted.org`), so those hosts are
  reachable only until the seal. After it the CLI runs sealed, as the sandbox user, in the repo, with a clean env. No root
  channel is used, so the E2B-only gates are lifted for type `runtime`.
- **What does not.** A CLI that calls an API or holds a secret at run time: a sealed sandbox has no network. Such a CLI
  gets a `CLI_INSTALL_FAILED` warning that says so. Go and cargo installs are refused on this path (no toolchain, more hosts).
- **Trade-off, option not built.** A sandbox opened per agent with the CLI's API host allowed, unsealed, and the
  credential as a `secrets: true` placeholder would run API CLIs. It keeps an open channel next to attacker-controlled PR
  code and model-chosen commands for the whole review, so the conservative path (sealed, offline) is the one built.
- **Cost.** The prefix lives in `/workspace` (tmpfs), counted in the sandbox's 2 GB.
- **Failure.** An install that fails never blocks the sandbox: the seal still happens and the review runs without it.

### The machine trusts the injector (13/11)

Before this, nothing put the cell CA in a machine: the in-process tests passed it to `curl --cacert`, and on the dev
cell a sandbox's `curl https://<secret's host>` failed certificate verification (`injector.handshake ... unknown
certificate authority`).

- **When.** Only for a claim with org secrets (`c.OrgSecrets`, after the cell dropped the reserved names and denied
  hosts) on a cell started with `-cell-ca-cert`. The agent asks it in that claim's `Up` and `CreateSandbox`
  requests (`driver.UpRequest.CellTrust`, `driver.SandboxRequest.CellTrust`; a sandbox only from a driver whose
  `Capabilities.SandboxCellTrust` says its sandboxes take the files); a claim without secrets is booted exactly as before.
- **What.** `cmd/cell` reads the injector's CA certificate (`-cell-ca-cert`, the file the injector's own
  `-cell-ca-cert` names; a key in it stops the cell) and its own public roots (`-machine-roots`, else the first of
  `machinetrust.SystemRootFiles` that holds a certificate: Debian's `/etc/ssl/certs/ca-certificates.crt`, RHEL's,
  Alpine's), never from the network. It writes, once at start, `<workdir>/trust/ca-bundle.pem` (every root, then the
  cell CA) and `cell-ca.pem` (the CA alone), 0644, certificates only (`internal/machinetrust`).
- **Compose services** (Run sides and setups, recipe fakes included). `compose/sandbox.Apply` binds both files
  read-only at `/etc/kodus/ca-bundle.pem` and `/etc/kodus/cell-ca.pem` and sets in every service's environment
  `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`, `GIT_SSL_CAINFO` (the bundle) and `NODE_EXTRA_CA_CERTS`
  (the CA alone: Node adds it to its own roots). The cell's values replace the compose file's and the recipe's,
  which reach the service's environment earlier; `environment` also wins over `env_file`. `VerifyCanonical` checks
  both binds and every value again on what compose will run. A compose file may not mount anything under
  `/etc/kodus`, with or without secrets. Recipe steps and `exec` run in those containers and inherit the variables.
- **Code sandboxes.** The tool container gets the two binds and the bundle over its system store
  (`/etc/ssl/certs/ca-certificates.crt`), all read-only. The guest agent sets the same variables for every command when
  both files are there (`guest.MountedTrustEnv`); a caller's own env still wins. A blank pool sandbox was made before
  any claim, without the binds, so a sandbox with secrets never takes one (`takesBlankSandbox`, admission included)
  and boots its own.
- **Names.** The five variables are reserved: the API refuses a secret named after one
  (`libs/runtime/api/domain/secrets.ts`) and the cell drops it (`machinetrust.EnvNames`).
- **Without the flag.** A cell that pushes policies and has no `-cell-ca-cert` logs `machine_trust.unconfigured`
  (alarm); its claims with secrets boot as before and their HTTPS to a secret's host fails verification.

Proven: `internal/agent/org_secrets_smoke_test.go` (`-tags dockersmoke`, real OpenBao) now runs `curl` in the sandbox
with no `--cacert`. It reaches the secret's host through the injector, the host receives the stored value, and a
public host's own certificate still verifies through the same bundle. With the cell's trust off, the same `curl`
fails with `SSL certificate problem: unable to get local issuer certificate`, the failure seen on the dev cell. Unit
tests: `machinetrust` (the bundle trusts the injector's leaf and the public roots; key, two certificates or a non-CA
refused), `compose/sandbox` and `compose` (binds and env on every service; none without secrets; recipe env cannot
replace the variables; nothing mounts under `/etc/kodus`), `dockergvisor` and `dockercli` (the sandbox's binds, Up
refused without the trust files), `guest`, the agent (`cell_trust_test.go`: only a claim with secrets is marked, a
sandbox with secrets skips the pool).

Known limits:

- **Java.** The JVM reads none of these variables: it trusts its own `cacerts`. `JAVA_TOOL_OPTIONS` with a converted
  truststore was not built: Go's standard library writes no PKCS#12 (a new dependency), and the variable belongs to the
  app (the recipe may not set it; a compose file that does would lose its own flags), and the JVM prints it on every
  start. A Java service that calls a secret's host needs the CA in its truststore itself, from the mounted file, for
  instance `keytool -importcert -noprompt -cacerts -alias kodus-cell -file /etc/kodus/cell-ca.pem` in its entrypoint,
  or `-Djavax.net.ssl.trustStore=` on its own command line pointing at a store made from `/etc/kodus/ca-bundle.pem`.
- **Other trust stores.** A runtime that ignores the variables and the system store keeps failing: Deno
  (`DENO_CERT`), a Rust binary built with `webpki-roots`, Python code that passes `certifi.where()` itself, a
  service image whose system store is elsewhere (the services' system store is the repository's image and is left
  alone; only the sandbox's, ours, is replaced).
- **Drivers.** docker-gvisor and the fake. local-docker mounts nothing.
- **Build steps.** A `RUN` in a Dockerfile gets no secret, so no CA either.
- **Rotation.** The bundle is built once at start: a new injector CA or new public roots reach machines after the cell
  restarts (the injector restarts with it on the dev cell and in the installer).

## Open questions

- Which consumer goes first: the review sandbox or custom agents. Step 1 serves both through the same contract.
- Which self-hosted customer waits, and on what hosts (plain VM, Kubernetes, on-premise). Decides how step 5 ships.
- Whether a Run gets every org secret or the ones its environment names. Every one for now: a secret is bound by its
  hosts, not by the environment.
- Whether a review sandbox of a PR from the repository itself (not a fork) should get the org's secrets by default.
  Off for every review sandbox today: the provider does not know whether the PR is a fork.
