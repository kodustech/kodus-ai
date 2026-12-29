# Shared image store: build once, share (2026-11-27)

> Status (checked against code 2026-11-28; provider note 2026-12-04): partial. **The dev stack runs with no registry for now**: pools have no `imageStore` and each host builds its own images. The store works with any `oci-registry` endpoint (a distribution or zot registry that trusts the hub's key); sections 3, 11 and 13 say what such an endpoint needs. Sections 13 and 14 record deploys and incidents on the previous provider (boat, removed 2026-12-04). First pass is built (hub grants, `oci-registry` provider, cell PR push/pull, cache grant); left: template reuse, GC and quota, fork policy, CI-mode build claim, org purge of the registry.

Design, first pass built on `kr/image-store` (section 12 says what, and what is left). Written from the code of the Runtime branch at `31d0ba55a`. A line marked "unverified" was not
measured or not read to the end. Terms: [glossary.md](glossary.md). Related: [e2e-suites.md](e2e-suites.md),
[host-providers.md](host-providers.md), [build-cache.md](build-cache.md), [shared-baked-environments.md](shared-baked-environments.md),
[incremental-pr-side.md](incremental-pr-side.md), [persistent-state.md](persistent-state.md).

## 1. Problem

| Fact | Where |
|---|---|
| A suite PR builds the PR side on every shard host: about 3 x (20 + 10) = 90 host-min, against about 40 as the target | `e2e-suites.md:634`, `:58-72` |
| The cell's PR build measures 17 to 31 min on this monorepo family; CI preps in 7.1 min | `e2e-suites.md:632-634` |
| The template rebuilds the environment although the setup just built it (1h17 measured by the owner; not recorded in the docs) | `build-template.ts:101-117` (a second setup on a second host; since 2026-12-06 a default-branch setup's own host is adopted instead, host-providers.md section 8.2.4) |
| pools without a registry (the dev stack today) do not share images, so no host can reuse another host's image | `host-providers.md` §8.2 |
| The pieces exist but are single-purpose: build cache pushed by the default branch's setup only (`cache_remote.go:15-30`), baked images shared by digest, never a PR's (`shared-baked-environments.md` s7), one static credential from a file (`driver.go:114`) | |

Goal: a PR's image is built once and read by the Run and every shard; a setup's layers and images are read by other
hosts and by the template. Nothing about it is visible to the customer.

## 2. Contract

The wire format is the OCI distribution API, which the cell already speaks (`remotecache.Registry`, `PushImage`,
`PullImage`, `share.go:41-42`). A provider differs only in **where the endpoint is and how a credential is minted**.
So the contract has two halves.

**Hub side port, `ImageStoreProvider`** (one per pool, named in the pool like the host class; config only changes):

- `endpointFor(pool)`: URL, CA, region label (internal only).
- `grant(ask)`: `{org, env, scope, mode, claimId, ttl}` returns `{endpoint, token, expiresAt, repos[]}`.
  `scope` is `main` (default branch: layers and images), `pr:<sha>` or `layers` (the build cache); `mode` is `read` or `write`.
- `revoke(claimId)`, `usage(org)`, `gc(org, policy)`, `purge(org)`.

**Cell side:** unchanged client (`Push`/`Pull` by key and digest, every blob checked against its digest), with the
credential taken from the claim instead of `-gvisor-build-cache-remote-auth-file`. New hello feature `imageStoreGrant`;
a hub that does not accept it never sends a grant and the cell behaves as today.

**Types in words:**

| Type | Fields |
|---|---|
| `StoreKey` | org, environment, scope, fingerprint. Extends `remotecache.ImageKey` |
| `ImageRef` | key, manifest digest, bytes, pushedAt, pushedBy claim |
| `StoreGrant` | endpoint, token, expiresAt, repos with `pull`/`push` |
| Hub record `runtime_pr_images` | org, env, prSha, fingerprint, digest, state `pending/ready/failed`, builderClaim, readyAt, expiresAt |

The hub never holds bytes. It holds digests, state and grants.

## 3. Provider implementations

| Provider | Endpoint | Credential | Fits when |
|---|---|---|---|
| **`oci-registry` (now)**: distribution or zot on a long-lived machine, local disk, TLS with a certificate the hub CA signs (or a public root) | `https://<store>/`, any `oci-registry` endpoint | The hub is the token service (Docker token auth): a short-lived JWT naming repositories and `pull`/`push`; the registry trusts the hub's public key (JWKS) | Hosts reach the endpoint; none runs for now |
| `ecr` (later) | the AWS account's ECR in the hosts' region | `GetAuthorizationToken` under an STS session policy scoped to `o-<h>/*`; 12 h token cannot be shortened, so the session policy and a short role session carry the expiry | Hosts run on AWS (`host-providers.md` 9.3) |
| another host provider's registry (later) | its own | Whatever mints a scoped, expiring token | Hosts run there |

Rule: **the store lives with the hosts.** A pool names its store; a PR's Run and shards are placed in one pool
(`candidate-pools.ts` already keeps base and PR in one pool), so their images never cross providers, and the control
plane (AWS) stores no customer image. Self-hosted cells keep their own registry (`build-cache.md:161`), unchanged.
Customer screens and the PR comment say "prepared once and reused" at most, never a provider, host or region.

A one-machine store has no replication. Its loss costs one cold build per environment, never data (images are
rebuildable; data volumes never go in, `shared-baked-environments.md` s7). Disk size, encryption and private networking
of such a machine are unverified (Open questions).

## 4. Isolation and credentials

**Namespace** (hash of org is its own segment, so an access rule grants one org and nothing more, as in `build-cache.md:149-152`):

```
o-<h(org)>/e-<h(org,env)>/main        default branch images and layers (setup writes)
o-<h(org)>/e-<h(org,env)>/pr-<h(sha)> one PR sha (the PR side's claim writes)
o-<h(org)>/e-<h(org,env)>/cache       BuildKit cache (exists today as e-<h(org,env,service)>)
```

One repository per PR sha because a token scopes repositories, not tags: a shared `pr` repository would let PR A
overwrite PR B's tag. Blobs dedupe across repositories of one org with a cross-repo mount (pull on `main`, push on `pr-*`),
so a PR push sends only changed layers. No cross-org mount is ever granted.

**Who gets what** (minted by the hub with `claim.acquire`, next to `sharedImages`, `claim.service.ts:684,764`; the claim
kind comes from the bound key, `candidate-pools.ts:50-66`):

| Claim | Read | Write |
|---|---|---|
| setup (default branch only, S-52) | main, cache | main, cache |
| template setup host (`template:<org>/<env>`) | main | cache (the cell exports only a claim the hub asked to seed, the default branch's) |
| Run PR side / suite build claim | main, cache | `pr-<sha>` only |
| suite shard (`suite:<org>/<run>/<n>`) | `pr-<sha>`, main | none; a CI suite's builder shard (`buildsPrImage`, PR side) writes `pr-<sha>` only |
| main re-run host | main | none |

**Credential rules:**

- Token lifetime 10 min, renewed through the heartbeat while the claim lives; the claim's end stops the renewal. That
  is the revocation: a registry validates a signature, not a denylist, so expiry is short by design. The hub also
  refuses new grants for a claim that ended, and records every grant.
- Delivered to the cell over the existing mutual-TLS channel, held in the cell's memory, never in a builder that runs
  code other than the default branch's. The builder runs RUN steps with no process sandbox in BuildKit (`build-cache.md`
  s3), so a PR build, a PR side's setup and a bake's build get no credential and no route to the store: the cell moves
  the files, as `cache_remote.go:23-25` does. Only the default branch's seeding setup's builder reads the cache grant,
  from a docker config of its own (`cache_grant.go` `builderGrantOf`, `egress_policy.go` `cacheStoreHost`).
- Scope is computed by the hub from the claim's own bound key, never from a cell's request. A shard's token names its
  own PR repository; another org's repository is a different prefix and is refused by signature, not by convention.
- **Digest pin.** The builder's cell reports `image.pushed {digest}`; the hub records it and gives that digest to the
  shards in `claim.acquire`. A shard pulls by digest (as `share.go:197`), so a tampered tag is useless.
- A PR image is read only by claims of the same org, environment and sha. It is never an input to a setup, a template or
  a main re-run (S-52). A fork PR's image is pushed and read the same way: it is the same code the shards already run, in
  gVisor, and it never receives the org's secrets (`claim.service.ts` `secretsFor`).

**Data at rest and transit:** TLS from the cell to the store, verified against the hub CA (as `cell register`).
Encryption at rest is the store disk's: it depends on where the registry runs (unverified); until then it is the same legal gate as the
template, `admission.allowOrgs` (`host-providers.md` §8.2, `pool.ts:87`). **Audit:** table `runtime_image_store_grants`
(claim, org, env, scope, mode, expiry) and cell events `store.push` / `store.pull` with bytes and ms, no names of files.
**No secrets in images:** the existing rules hold: build secrets are BuildKit mounts, the pre-push scan refuses a layer
holding a claim secret value (`shared-baked-environments.md` s7, `CheckImageSecrets`), placeholders replaced at boot never in a
layer. The PR push uses the same scan with the PR claim's redactor list.

## 5. Flows

```mermaid
sequenceDiagram
    participant E as Suite engine
    participant H as Hub
    participant B as Builder claim (Run PR side)
    participant S as Store (on the hosts' provider)
    participant K as Shard host x3
    E->>H: PR event, plan shards
    H->>B: claim.acquire + grant(main read, cache read, pr-sha write)
    E->>K: start shard hosts from the template (parallel with the build)
    B->>S: pull cache (main)
    B->>B: build PR side (warm layers)
    B->>S: push image to pr-sha (cross-repo mount of main's layers)
    B->>H: image.pushed {digest}
    H->>H: runtime_pr_images ready, digest recorded
    H->>K: claim.acquire + grant(pr-sha read) + digest
    K->>S: pull by digest, check every blob
    K->>K: no build, run the shard's specs
    Note over B: the Run's own probes run on B meanwhile
    K-->>E: results; failed specs re-run on their own host
    E->>H: end, revoke, schedule pr-sha for GC
```

1. **Setup writes main's layers.** Today the default-branch setup pushes the cache in the background
   (`cache_remote.go:140-165`, `build.go:828`) and can push its images (`share.go`). Both stay; the credential becomes a
   grant. The setup's host is not the only reader: any host reads them.
2. **Template reuses the setup's image.** Today `buildEnvironmentTemplate` boots a second setup host and waits for its
   bake (`build-template.ts:102,117`). New: the template host's claim receives `sharedImages` for the fingerprint the
   setup just pushed (the rule "a setup never" at `claim.service.ts:765` changes for the `template:` bound key only),
   pulls instead of building, seeds its data from scratch as today (data never shared), and seals. The `waitForBake`
   contract is unchanged: a bake with `build.done source=shared`. If the pull fails it builds, as today.
3. **The Run's PR side builds once and pushes.** The builder claim pulls main's cache, builds, pushes the PR image to
   `pr-<sha>`, reports the digest. In Run mode this is the Run's own PR claim when its build is the suite's
   (open question 3); in CI mode (no Run) it is a dedicated build claim.
4. **Shards pull, no build.** Shard hosts start from the template at the same time as the build, so host boot is hidden
   behind it. Their `claim.acquire` completes when the digest is `ready`. They run in parallel with the Run's own probes.
5. **Re-run on main** pulls main's image: the template disk already holds it; a template that lags pulls from `main`.
6. **Retention and GC, per org.** `main`: last 2 images per environment (`SHARED_IMAGE_BAKES_KEPT`); `cache`: today's
   eviction plus the registry rule. `pr-<sha>`: deleted by the hub 6 h after the suite run ends (the re-run needs it),
   hard 48 h. A per-org quota (starts at 100 GB, unverified size of one image) refuses a push past it: the PR falls back
   to build. `org.purge` (`persistent-state.md` D13) also deletes `o-<h>/`. The registry's own lifecycle rule is the
   backstop, not the policy.

## 6. Failure modes

Rule: the store only makes things faster. **No store failure fails a Run** (persistent-state D10).

| Case | Behavior |
|---|---|
| Store down or slow; grant mint fails | Claim starts with no grant, builds as today (`build.cache.remote.pull_failed` pattern, `cache_remote.go:99-112`); logged, counted |
| Push fails or secret scan trips | `image.pushed` says `failed`; the hub marks the row `failed` and shards build themselves. Run goes on |
| Shard waits for a digest | Waits at most 3 min after the builder ends or fails, then builds. Never beyond the shard timeout |
| Digest or blob mismatch, manifest not an image | Refused, nothing loaded, build locally, alarm (as `share.go`) |
| Token expired mid-pull | Cell asks for a renewal; if refused, ends the pull and builds |
| Builder host dies | Row stays `pending` until the claim's lease ends, then `failed`; shards build |
| Quota reached | No push; fallback as above |
| Store machine lost | Everything is rebuilt once; no data lost (images and cache only) |
| Old hub or old cell | No grant is sent or understood; today's behavior |

## 7. Contradictions with decided items

| Decided item | What it says | Reason to reopen |
|---|---|---|
| `host-providers.md` §8.2 "image-provider pools do not use [the bake registry]" | no shared image path on the image provider | The PR build is paid per shard (`e2e-suites.md:634`) and the template rebuilds (1h17). A registry reachable from the hosts reaches the same goal; the registry itself is the same code |
| `shared-baked-environments.md` s7 "Anything a PR claim built never goes" | PR images never leave the host | New class, never mixed: its own repository per sha, read only by that PR's claims, never by setup, template or main |
| `claim.service.ts:765` / shared-baked s10 "a setup never" gets sharedImages | Only Run builds pull | The `template:` claim must pull to stop rebuilding. Still not a PR claim |
| `build-cache.md:147` "Nothing else pushes" (only the default branch's setup) | Only main writes the store | A PR claim now writes, to its own `pr-<sha>`, never to main or cache. S-52 holds because the PR never writes what main reads |
| `build-cache.md:141` optional basic auth from a file; `driver.go:114` | One static credential per cell | Static credential with write on every org is the wrong shape for hosts that run PR code. Replaced by per-claim grants |
| `host-providers.md` §8.2, §14 item 2 (legal on customer data at rest at the image provider) | Only Kodus's org on agent37 until legal signs | Not reversed: the store extends the same gate (`allowOrgs`) to images and layers. Listed so legal sees the larger surface |
| `e2e-suites.md:58-72` step 3 and `:632-634` (15.1 item 2) | Each shard builds the PR side | This design is the "build-once-share step" that item names |
| `host-providers.md` §8.2 previous template as the build source | Setup host created from the previous template | Stays; the image arrives by pull, the template disk still seeds the cache |

Not contradicted, on purpose: persistent-state D4/D9 (data and tool layers stay per cell and per org; data volumes never go
in the store), S-52 (a PR's code never enters a template or main), `build-cache.md` "builder never sees the store".

## 8. Rollout (each step starts with a failing test; sizes are guesses)

| # | Step | Size |
|---|---|---|
| 1 | Store on a long-lived machine (not running for now): registry + hub token service (JWKS), TLS from the hub CA, per-org quota; IaC in the infra repo | M |
| 2 | Hub: `ImageStoreProvider` port, `oci-registry` adapter, grant minting from the bound key, `runtime_image_store_grants`, a fake provider and conformance suite | M |
| 3 | Cell: take the grant from `claim.acquire`, renew via heartbeat, drop the auth file; hello feature; old-hub path unchanged | M |
| 4 | PR image: push to `pr-<sha>`, scan, `image.pushed`, `runtime_pr_images`, digest in `claim.acquire` | M |
| 5 | Suite engine: build claim in CI mode, shards start in parallel and wait for the digest, fallback after 3 min | L |
| 6 | Template pulls the setup's image (`template:` claim gets `sharedImages`) | S |
| 7 | GC, quota, purge, retention of `pr-*` | M |
| 8 | Events and the report line; measure on one large monorepo (Kodus's org only, then others after legal) | S |
| later | `ecr` provider when an AWS `perRun` pool exists | M |

Release: steps 3 to 5 change the hello, `claim.acquire` and durable workflows: new `RUNTIME_RELEASE_VERSION`.

## 9. Metrics

Model for a large monorepo, 3 shards, per PR (not measured): build 20 min once on a warm cache, push 2, pull 3 per
shard, Cypress 10 per shard.

| | Today | Shared store | With incremental PR side (build 5) |
|---|---|---|---|
| Host-min | 3 x (20 + 10) = 90 | 20 + 2 + 3 x (3 + 10) = 61 (-32%) | 5 + 2 + 39 = 46 |
| Suite wall | 30 | 35 (shard boot overlaps the build) | 20 |
| Cost at $0.072/h | $0.108 | $0.073 | $0.055 |

Honest read: the store cuts host-min by about a third and does **not** cut wall time by itself (one build is not faster
than three parallel ones). It buys back wall time only with the incremental PR side or by running the Run's probes during
the pull. Target to ship: **host-min per PR at most 65 and wall at most today + 5 min**; reaching about 40 needs
`incremental-pr-side.md`.

How to measure: `machine-minutes` per claim (`pg-machine-minutes.store.ts`) summed per suite run, before and after on the
same repository, alternate PRs by flag; store events give push and pull bytes and ms, hit rate (`source=shared` over
all shard builds), fallback rate, store error rate, time from builder end to last shard start, GC freed bytes, quota use.
Success: hit rate at least 95%, fallback under 5%, no Run failed by the store (zero), pull p95 under 4 min, template
rebuild time down from 1h17 to the pull plus seed (target under 15 min, unverified).

## 10. Open questions for the owner

1. The store machine (none runs for now): disk size and encryption at rest, a private network to the hosts, where it can live long-term? Without encryption at rest, is the legal gate enough?
2. Seed time: how long does the template take to seed data once images are pulled? It decides whether 1h17 falls to 15 min.
3. Is the Run's PR-side image the same as the suite's (`service: e2e`, same compose build)? If not, the suite needs its
   own build claim in Run mode too.
4. Quota and `pr-<sha>` retention (100 GB, 6 h after the run, 48 h hard): accept as first values?
5. Short token (10 min) renewed by heartbeat versus a longer one: is revocation by expiry acceptable, or must the
   registry check a denylist (more moving parts)?
6. Cypress shards that wait for the digest: start hosts with the build (idle host-min, about 3 min each) or after the push (slower)?
7. Fork PRs: push and share their images within the PR as designed, or build per shard as today?

## 11. Deploy notes for the registry machine (not created by this pass)

The `oci-registry` provider talks to a CNCF distribution registry (`registry:2`) that trusts the hub's public key. Nothing here
creates a machine; it is what the infra repository applies on a long-lived machine.

1. **Signing key (hub).** `openssl ecparam -name prime256v1 -genkey -noout | openssl pkcs8 -topk8 -nocrypt -out image-store-signing.key`.
   It must be EC P-256 (the hub refuses another type at boot). The hub reads it from the file `RUNTIME_IMAGE_STORE_SIGNING_KEY`
   names, never from an inline value. Without it a pool whose store is `oci-registry` gets no grant and builds as before.
2. **Certificate (registry).** `openssl req -new -x509 -key image-store-signing.key -subj /CN=kodus-runtime-hub -days 3650 -out hub-image-store.pem`.
   Only this public certificate goes to the registry machine.
3. **Registry config** (`/etc/docker/registry/config.yml`):
   ```yaml
   version: 0.1
   storage:
     filesystem: { rootdirectory: /var/lib/registry }
     delete: { enabled: true }          # the GC of step 7 deletes by digest
   http:
     addr: :5000
     tls: { certificate: /etc/registry/tls.crt, key: /etc/registry/tls.key }
   auth:
     token:
       realm: https://hub.invalid/unused   # required by the schema; cells hold a token already and never ask a realm
       service: kodus-image-store          # = the pool's imageStore.service
       issuer: kodus-runtime-hub           # fixed by the hub (IMAGE_STORE_TOKEN_ISSUER)
       rootcertbundle: /etc/registry/hub-image-store.pem
   ```
   The registry looks the token's `kid` up among the keys of `rootcertbundle`. The hub computes it as distribution does (libtrust:
   SHA-256 of the SPKI DER, 30 bytes, base32, 12 groups of 4). **Unverified against a real registry**: the first deploy must
   push one image with a hub-minted token before anything else.
4. **Pool file** (applied with `runtime-fleet apply`, next to the agent37 pool; no host drifts because the block is not in the spec hash):
   ```yaml
   imageStore:
     provider: oci-registry
     endpoint: https://<store host>
     prefix: kodus-ci
     service: kodus-image-store
     tokenTtlSeconds: 600
   ```
5. **TLS trust.** The cell's registry client trusts the system roots only. Until the client learns the hub CA, the store's
   certificate for step 3 must chain to a public root (or the cell image must carry the CA). TODO in section 12.
6. **Disk.** One machine, local disk, no replication; size and encryption at rest are open question 1. Losing it costs one cold
   build per environment.

## 12. First pass: built, changed, left

Branch `kr/image-store`. Built: rollout steps 2 (hub), 4, 5 and 8 (metrics), the port and its config, the `oci-registry` provider, and the
cell's PR push and pull. Step 1 (the machine) is section 11; steps 3 (drop the auth file), 6 and 7 are below.

**What the design said and the code does differently**

| Design | Built | Why |
|---|---|---|
| `grant({org, env, scope, mode, claimId, ttl})` | `grant(config, {claimId, organizationId, repos, ttlSeconds}, now)`; the hub computes `repos` with `planGrant` | The scope rule is the same for every provider; a provider only mints. `usage`, `gc` and `purge` are not on the port yet |
| `runtime_pr_images` row per fingerprint | One row per org, environment and PR sha, `images` jsonb of `{fingerprint, digest, bytes, pushMs}`, state `pending/ready/failed` | The row is `pending` before any fingerprint is known |
| Shard waits at most 3 min after the builder ends | It waits while the builder's claim is live, until the row is ready or failed, a builder that left the live states fails the row (except one released after its boot: its push may still run, so the row stays pending and its credential valid for 25 min after the release, until `image.pushed` or that hold ends), or the suite's deadline passes (`prImageDeadlineAt`, at most 90 min; `RUNTIME_PR_IMAGE_WAIT_SECONDS` (1800) only for a caller that sends none). A builder gone with no hold left refuses the shard at once with `builder_ended`. The sweep renews a held builder's push credential (`claim.renew`) while the hold lasts. The wait runs before the claim is admitted | A builder that dies through a path that never tells the service (a revocation, a lease sweep) is caught by reading its claim |
| Renewed "through the heartbeat" | Inside `claim.renew` (`imageStoreGrant`), the Run owner's lease renewal | That is the heartbeat the hub already drives per claim; the cell's own heartbeat is not claim-scoped |
| Grants for every claim kind | Minted for every kind (`planGrant`); the cell uses only `pr` this pass | Main and cache reads and the auth file are step 3 |
| `image.pushed {digest}` | `image.pushed {status, images[], reason?}`, feature `imageStore` (accepted by the hub) | One frame per claim, many service images |
| (not in the design) | A release waits up to 3 min for the PR push to report (`Config.StorePushWait`) | The push reads the claim's built images, which a release removes |

**Behavior that holds, each with a test:** a grant never widens past the bound key; a PR claim writes only its own `pr-<sha>`; a store
failure at grant, push or pull leaves today's cold build; the token is in memory only, formatted as `[redacted]`, never in a builder;
`planGrant` and the Go cell hash repository names the same (golden values in `image-store.spec.ts`).

**TODO, next pass**

- Step 3, built on `kr/cache-grant` (`cache_grant.go`): the default branch's seeding setup whose grant has `cache` scope reads main's BuildKit cache and, with the push right, writes it (a PR build gets no registry cache through its builder: the token would be the PR code's), as `--import-cache`/`--export-cache type=registry` (tag per service, `ignore-error`). The token reaches BuildKit through a docker config (`registrytoken`) beside the build's output, rewritten on `claim.renew`, removed when the build ends; a PR side never exports. The pool's `imageStore` decides; `-gvisor-build-cache-remote` stays as a local override and as the basic-auth path for other registries. `build.timing` carries `cacheImportMs`, `cacheExportMs`, `layersCached`, `layersTotal`, `layerHitRate`. Unverified live: that BuildKit's client takes `registrytoken` from the config and re-reads it after a renewal; that the builder's network reaches the registry (it did not: the resolver answered "no such host" for the store's name and the import was skipped, every build cold; the claim's policy now allows the store's host, and the builder's uninspected hosts, when the grant reads the cache, `cacheStoreHost`). Template and main-image reads (`main` scope) are not part of this step.
- Step 6: the template reuses the setup's image (`template:` claim gets `sharedImages`).
- Step 7: GC of `pr-*` (6 h after the run, 48 h hard; `runtime_pr_images.expires_at` is set, nothing sweeps rows or images yet),
  per-org quota, `org.purge` of the registry prefix (the two tables are already purged with the org), `usage`/`gc`/`purge` on the port.
- Fork PR policy (open question 7): today a fork PR's image is pushed and shared as designed in section 4.
- CI mode: a dedicated build claim when there is no Run; today only the Run's PR side builds and pushes. Open question 3 (is the Run's
  image the suite's) decides whether Run mode needs its own build claim too.
- The cell trusts system roots only (section 11, step 5). The libtrust key id is unverified against a real registry.
- `RUNTIME_RELEASE_VERSION` bump (section 8 release note) and the report line in the product for "prepared once and reused".
- Measure on one large monorepo (section 9): `runtime_image_store_shard_total` (pulled over all outcomes is the hit rate),
  `runtime_image_store_shard_time` (kind pull against build), `runtime_claim_boot_phase{phase=build, consumer=suite}`, and the machine minutes per claim.


## 13. First deploy on the dev pool (27/11, on the previous provider, boat, removed 2026-12-04; the machine is gone)

- Machine: boat sandbox `kodus-image-store-dev`, `default` type, no auto-stop, `registry:2` (2.8.3) on its disk, port 5000 hosted by boat
  as a public HTTPS URL. The TLS certificate is boat's edge (a public root), so section 11 step 5 holds with no CA in the cell; the registry
  itself speaks HTTP behind the edge. Auth is the hub token only: no token is a 401.
- The libtrust key id the hub computes is accepted by a real registry (section 12's unverified item is closed): push of config, layer and
  manifest, then pull by digest with a second token, byte for byte.
- Refused with 401: a shard pushing, a PR claim writing `main`, another org's token reading or writing this org's repository, no token,
  and a token signed by another key.
- Not usable yet: the remote build cache. The cell's `-gvisor-build-cache-remote` sends basic auth from an auth file, which a token-auth
  registry refuses (section 12 step 3 is the fix). The flag also lives in the cell's own config, which a host takes from its cell base
  snapshot, not from the pool file, so turning it on means a new base.


## 14. Why the PR side builds cold, and what the cache grant now covers (28/11)

Path of a PR build today: the cell runs one rootless BuildKit per service (`build.go` `runBuild`), never `docker build` or compose
build, so `cache_from` in a compose file is not a lever. Its cache input, in order: the environment's BuildKit state as a
copy-on-write view (`buildCacheInput`, needs `-gvisor-build-state`, off by default), else the exported local cache, else, with a
grant that names `cache` with a pull right, `--import-cache type=registry` (`attachRemoteCache`, only when the input is `cold`).
The default branch's seeding setup exports `mode=max,ignore-error=true` to the same reference. The images the template carries
are in the host's Docker, which the builder cannot read, so they are not a cache source.

Measured on the dev stack (read-only): the last Run that built on a PR side recorded `buildSteps 18, buildCached 0`, 943 s of
apply and its three slowest `app` steps at 160 to 250 s. `runtime_shared_images` holds no row, and of two `runtime_pr_images` rows one is
`failed builder_ended` and one still `pending`. The cell's `build.cache.input` and `build.timing` lines live on the ephemeral host and
reach nowhere the hub reads, so the input mode of those builds is not provable from the stack: unverified.

Found in the code: the template's setup claim, the build the Runs start from, was granted `main` read only, so its build could not
export the cache a PR imports; the only writer was a separate default-branch `setup:` claim. Changed: the template claim now holds
`cache` with the push right (a PR side never does), and every build logs `cacheInput`, `layersCached`, `layersTotal`, `layerHitRate`.
The hub counts the cached and built steps and times the build by side (`runtime.claim.build_layers`, `runtime.claim.build_time`).
To verify live: after a template build, the registry has a `cache` tag per service; a PR Run's `build.timing` shows
`cacheInput=remote`-style import (`cacheRemoteImport=true`) with a hit rate well above 0, and `runtime_claim_build_layers{side="pr"}` cached over total.


## 15. Why a Run's shards never got the PR image, and what changed (28/11)

Measured on the dev stack (read-only), Run e2ac9ffd (suite run ecdd0ff5): the Run's PR claim booted in 18 minutes (build 730 s) and
told the hub `image.pushed status=failed reason=push_failed` 12 minutes after its acquire; `runtime_pr_images` kept the row `failed
push_failed`, and `runtime_image_store_grants` shows the claim's grant with `renewals 0`, issued 19:25:04 and expiring 19:35:04 (the
pool's 600 s token). The push started at 19:37:33, so the cell found its credential expired (`pushPRImages` skips an image when
`creds.Live` is false and reports `push_failed`). The credential is renewed with the lease (`claim.renew`), and the hub only renews a
`bound` claim (`RENEWABLE_CLAIM_STATES`), so nothing renewed it during the build: any build longer than the token's life loses its push.
The other row, `failed builder_ended`, was the earlier cancelled Run's builder. The shards' suite claims never reached the hub's claim
table: they were not admitted before the Run ended (the hub's `prepare` holds a shard before admission while the image is pending, and
the engine's claim wait was the 10 minute host wait). Not provable from the stack: the worker logs nothing about the engine's own waits.

Changed (hub and worker, no Go, no new cell base):

- The hub renews the credential of a claim that is still booting (`ImageStoreService.keepFresh`, every 2 minutes, sent as `claim.renew`
  with the new grant; the cell takes it in `renewStore` before it looks at the lease).
- A Run's PR-side shard asks `awaitPrImage`: the hub waits for the builder (also for one that has not started, and for a row an earlier
  attempt left `failed builder_ended`, for 90 s) up to the suite's deadline (`RUNTIME_PR_IMAGE_WAIT_SECONDS` without one), then boots the shard from the pull. With no image
  (failed, builder ended, cap, no builder) it refuses with the blocker `pr_image_unavailable`, `PR image unavailable: <cause>`, minting
  no credential and starting nothing. A PR side that `nothing_built` still lets the shard build. CI mode and baselines are unchanged.
- The engine bounds that shard's claim by the suite's deadline, not by the host wait, and reports the specs `not_run` with the cause
  (never `infra`, never a fresh cold host).

### 15.1 Follow-up (29/11): a failed row is not sticky, and the push retries

From the code (`image-store.service.ts`, `prstore.go`); unit-tested, not proven live.

- A `failed` PR image row from an earlier attempt of the same commit refused every later Run of it. A waiting shard now believes such a row (or a `builder_ended`) only after `PR_IMAGE_STALE_GRACE_MS` (90 s); a push failure the shard watched happen (it saw the row `pending`) is believed at once. While it waits, the new Run's builder restarts the push; the hub grants at most `PR_IMAGE_MAX_ATTEMPTS_PER_DAY` (3) pushes per commit per day (counted from `runtime_image_store_grants` rows with a `pr` push scope). Past that it logs `image_store.pr_image_retry_exhausted` and stops restarting. When the last builder ended without a result (`builder_ended`: its claim ended, a host lost, a Run timed out), the failure is the platform's and the ceiling is `PR_IMAGE_MAX_ATTEMPTS_ABSOLUTE` (8) instead (2026-11-30: a commit whose earlier Runs had died spent its 3 attempts and the next Run's shards ran nothing).
- The refusal (`image_store.pr_image_unavailable`) and the failure (`image_store.pr_image_failed`) log the reason the cell sent, the row state and the builder claim.
- The cell pushes each image up to 3 times (`prPushAttempts`), each with a fresh registry grant and its own deadline (`remotePushTimeout`, 30 min). An expired token is reported (`token_expired`), not skipped silently. The reason sent to the hub is `push_failed: <class>: <message>` with URLs, paths and secrets scrubbed, at most 240 characters; each retry logs `build.pr_image.push_retry`.
- Two causes of a PR image that never reached the store, found on the previous provider (boat) 2026-11-29 (unit-tested, not yet proven live on base v44):
  - The ingress in front of that store refused a request body past 500 MiB with 413 (the registry itself logs nothing; the largest blob it ever took is 499.8 MiB). A built app's image had a larger layer, so the push failed on every try (`push_failed: registry_413`). A blob past `remotecache.DefaultChunkBytes` (64 MiB) now goes up as `PATCH` requests with `Content-Range` and a closing `PUT` with no body; the build cache and the bake share take the same path.
  - A reset of the PR side (the first round's) brought the machine up again, bound the store anew, built nothing (the machine's own image) and told the hub `nothing_built` while the first up's push still ran; the hub recorded that as the row's failure. The first binding now stands and a machine tells `image.pushed` once.

## 16. A Run's PR claim reuses a ready image, and a fingerprint miss is visible (30/11)

Built and unit-tested (hub spec, Go driver tests); not proven live.

- **Why:** `planGrant` gave every Run PR claim `pr:rw` and `prepare` never read the row, so a second Run of a sha whose row was `ready` rebuilt (about 286 s) and
  re-pushed 8.7 GB; `startPrImage` leaves a ready row alone and `finishPrImage` settles only a pending one, so the hub ignored the result (`image.pushed outcome=ignored`).
- **Hub** (`image-store.service.ts`, `prepare`; `planGrant` stays pure): for a `run` key on side `pr`, before minting, the row for (org, env, sha) is read
  (`prImage` already hides an expired row). Ready with images: the `pr` repository is granted `pr:r`, the row's images go out as `prImages` exactly as for a
  suite shard, `startPrImage` is not called, and `image_store.pr_image_reused` is logged. Pending, failed or absent: unchanged (`pr:rw`, `startPrImage`).
- **Cell, unchanged for this:** `prImagesOf` maps `prImages` for any claim; `bindPRStore` builds `pull[fingerprint]=digest`; `build.go` pulls when its own fingerprint is
  offered; `startPRPush` returns at once without a push right on the `pr` repository and `claimStore.pushed` is only made for one, so no `image.pushed` is expected.
- **Miss visibility** (no protocol change): a build offered PR images whose fingerprint is not among them logs `build.pr_image.miss` (service, computed fingerprint,
  offered fingerprints, 12 characters each, Dockerfile path, target, build-arg names sorted, context path; never a value or file) and records the boot phase
  `pr image miss`. An offered image that was not taken records `pr image not taken: <code>` (`not_granted`, `creds_expired`, `bad_input`, `registry`, `tmpdir`,
  `digest_mismatch`, `pull`, `load`) next to the existing `build.pr_image.*` lines; a pull still records `pull pr image`. Phases are clamped to at least 1 ms because
  `MergePhases` drops zero. They travel in the phases of `claim.ready` like any boot phase. The cause of Problem 2 (why every shard built) is still unknown: the
  next shard run will show the computed against the offered fingerprints and the inputs.
- **Known limit:** a ready row whose images cannot serve (registry blobs collected, or built from another recipe) keeps being offered until it expires
  (`PR_IMAGE_HARD_TTL_MS`): each Run of that sha pulls or misses, then builds, and never re-seeds the row. The cost is the build the reuse was meant to save, never a
  wrong image (the cell takes only its own fingerprint). Invalidating the row on a reported miss or failed pull is not built.
- **Telemetry:** `pull pr image`, `pr image miss` and `pr image not taken: <code>` are cell phase names (`CELL_PHASE_NAMES` and the code pattern in
  `libs/runtime/telemetry/catalog.ts`), so logs carry them by name instead of `build step`. A build with no computed fingerprint records neither.

## 17. The PR image pull moves every layer; what is measured now (01/12)

Observed (dev, Run 107549ae): "pull pr image" took 444 s for an 8.7 GB image, slower than a rebuild
(~287 s with 5/18 cached steps) although the image shares most layers with the base image the host
loaded from the env template.

Confirmed in code: the push is per layer (HEAD check, `sentBytes` in `build.pr_image.pushed`), but the
pull is not. `takePR` (`prstore.go`) calls `remotecache.PullImage` (`remotecache/image.go`), which GETs
the manifest, then `fetchBlobs` GETs the config and every layer into `<tarball>.d`, packs them into one
`docker load` archive (`writeLoadable`) and `LoadImage` loads it. Nothing asks the host which layers it
has, so all 8.7 GB cross the network, are re-written to disk as a tar, and are re-read by `docker load`.

Built, unit-tested, not proven live: visibility only. `takePR` asks the daemon for the diff ids of its
local images (`dockercli.CLI.HostLayerDiffIDs`, no pull) and `PullImage(..., WithHostLayers(set))` matches
them with the image config's `rootfs.diff_ids`. `build.pr_image.pulled` now carries `layers`,
`hostLayers` and `hostBytes` next to `blobs` and `bytes`; `hostBytes` is what a layer-aware pull could
skip. Behaviour, digest check and grant scope are unchanged.

Why the skip itself is not built here: `docker load` needs the bytes of every layer in the archive, and
the host's copy is addressed by diff id (uncompressed) while the store's blobs by compressed digest, so a
layer cannot be left out of the archive. Design for the next step, to be decided with the measured
`hostBytes`: (a) `docker pull <store>/<repo>@<digest>` through a dockerd that can authenticate to the
store (needs a credential helper for the claim's short-lived token, a grant change); or (b) for each
host-held layer, read it from the local daemon (`docker save` of the base image) and put the
uncompressed tar in the archive instead of fetching the blob, checking the diff id from the config; the
classic store accepts uncompressed layers, the containerd store needs the compressed digests to match
the OCI index, so (b) needs a probe per store type first. Either keeps the fallback: any failure builds.

### 17.1 Decision: the host supplies the layers it holds, on the classic store only (06/12)

Chosen: a third design, (b) narrowed to what the Docker CLI can prove, not (a).

Why not (a), `docker pull` through a dockerd that authenticates to the store: dockerd would hold the
claim's token, or a credential helper would hand it over, which widens the grant the cell keeps to
itself (the builder and the daemon never hold the store's credential, section 4). It also skips a layer
only when dockerd knows its compressed digest. A layer the host got through `docker load` has no such
record on the classic store, so the pull would still move it. It cannot be shown to skip anything.

What is built (all in the cell, the grant and its scope unchanged):

1. `takePR` reads which store the host uses (`docker info`: `driver-type io.containerd.snapshotter.*`
   is the containerd store) and which local image holds each layer diff id (`HostLayerImages`).
2. `PullImage` fetches the manifest and the config as before, matches the config's `rootfs.diff_ids`
   with the host's set, and asks a `HostLayerSource` for the held layers.
3. The source (`ExtractHostLayers`) runs `docker save` of the fewest images that hold them, reads the
   stream as it goes and writes only the wanted layers, named by diff id. Nothing else in the stream
   touches the disk and no file name comes from the stream.
4. Every layer taken from the host is hashed again by `PullImage` and must equal its diff id. One that
   is not (a failed save, a file outside the pull's directory, other bytes) is fetched from the store as
   if the host did not hold it and counted in `rejectedLayers`. A blob taken from the store is still
   checked against its descriptor as it streams, and the manifest against the hub's digest. A store
   layer that is missing, or does not match, still fails the pull and the claim builds. Skipping never
   hides either.
5. The archive for `docker load` is `manifest.json` alone, with the host's plain layers named where the
   store's blobs would be. An OCI index would name the compressed blobs that were not fetched, so none is
   written. `docker load` on the classic store reads layers named by `manifest.json`, plain or
   compressed, and checks their diff ids against the config. `LoadImage` still checks the tarball is
   exactly the one image asked for.

Stores. Only the classic store takes plain layers. The containerd store keeps blobs by compressed digest;
the base layers on the host and the gzip layers the store holds are different bytes of the same diff id,
so a plain layer cannot stand in for a blob there. A host on the containerd store, or one whose store
cannot be read, gets the whole pull as before; the log says `skip: store_not_classic` or
`store_unknown`. Doing the same on containerd needs the host's content store addressed by diff id
(the `containerd.io/uncompressed` label), which the Docker CLI does not expose; it is left to a
design that talks to containerd, not guessed.

Log. `build.pr_image.pulled` keeps `blobs` and `bytes` (what crossed the network) and `layers`,
`hostLayers`, `hostBytes` (what the host held), and adds `store`, `skippedLayers`, `skippedBytes` (the
compressed bytes the store did not move), `rejectedLayers` and `skip` (empty when the skip ran, else why
not: `store_not_classic`, `store_unknown`, `hostlayers_failed`). A live Run proves the change when
`bytes` is about the config plus the PR's own layers and `skippedBytes` is close to `hostBytes`.

Not proven live: the real `docker save` layout of the daemons on the dev pool (the extractor takes
`blobs/sha256/<diff id>`, Docker 25 and later, and `<id>/layer.tar`, earlier), the real `docker load` of
a mixed archive, and the time `docker save` of the base image takes against the 8.7 GB network pull.

### 17.2 The containerd store: the daemon pulls natively (06/12)

The dev hosts run Docker's containerd image store (`docker info`: `overlayfs|[["driver-type","io.containerd.snapshotter.v1"]]`),
so 17.1 does nothing there. On that store design (a) is the right one, and the credential concern in 17.1 does
not hold, so it is built.

Credential. Registry credentials reach dockerd per request, from the client: the Engine API takes them as the
`X-Registry-Auth` header ("Authentication for registries is handled client side"), and the docker CLI fills
it from its config. dockerd keeps nothing. Its containerd image service sends a `registrytoken` as
`Authorization: Bearer <token>` on every request to that registry (`daemon/containerd/resolver.go`,
`bearerAuthorizer`), which is what the store's hub token is. Checked live on a containerd-store daemon: a
config directory holding only `{"auths":{"<host>":{"registrytoken":"..."}}}`, given as `docker --config <dir>
pull`, made dockerd send `Authorization: Bearer <token>` on the manifest and blob requests. So the cell hands
the claim's token to the one pull through a config directory made for it (mode 0700, only that registry's token),
removed when the pull returns. It is in no argv, log, error or persistent file, and the grant and its scope are
unchanged.

Do the digests match? Yes for what the cell pushes today, in the common case, and the push is changed for the
rest. `docker save` on the containerd store writes each layer as the daemon stores it. `PushImage` pushes those
bytes unchanged: a gzip layer is left alone (`CompressImageLayers` only touches plain layers, which the
containerd store does not write), and the manifest's layer digests are the daemon's own blob digests. Measured
here: an image built on a base the host holds was saved, pushed with the cell's code and pulled by digest from a
registry; the registry served the manifest and no blob (not even the config), because the host held every blob
under the same compressed digest. What did not match was a zstd layer: `ConvertZstdLayers` rewrote it as gzip,
a different digest, which would make every layer built from the zstd BuildKit cache move again. So on a
containerd host the zstd layer is now pushed as stored and scanned through the host's zstd decoder
(`CheckImageSecretsWith`), not rewritten. A classic-store host, or one whose store cannot be read, keeps the
conversion (its load takes gzip or plain only). What can still miss: a base the host got another way (a layer
the daemon recompressed on import has another digest), which the log shows as downloaded layers.

What is built. For a containerd host `takePR` reads the manifest itself (`ImageLayers`: GET by the hub's digest,
checked against it, no blob read; a store serving other bytes is `digest_mismatch`, an alarm, before the daemon is
asked), has the daemon pull `host/repo@digest` (`PullRegistryImage`), checks that the image it holds has the digest as its
id (on this store the id is the manifest digest), tags it as the build's own name, removes the store's name and
checks the tag is still there. The daemon verifies each blob it fetches against the manifest. Any failure in
that path (an endpoint the daemon cannot pull from, a pull error, a wrong id) leaves the archive pull of 17.1 to
run, the whole image as before; if that fails too, the claim builds.

Log. `build.pr_image.pulled` has `path` (`native` or `archive`), `store`, `skippedLayers`, `skippedBytes` (the
manifest's compressed bytes of the layers the daemon did not print as downloaded), `blobs` and `bytes` (the layers it
did download), and `skip` (empty on success, else `native_failed`, `native_manifest`, `native_endpoint`,
`native_id_mismatch`, `store_not_classic`, `store_unknown`, `hostlayers_failed`). The split between skipped and
downloaded comes from the daemon's pull output (`<12 hex>: Pulling fs layer|Download complete|Pull complete`), not
from a count of bytes on the wire.

Live checks. On a dev Run host: (1) `build.pr_image.pulled` with `path:"native"`, `bytes` near the PR's own layers
and `skippedBytes` near the base's; (2) "pull pr image" time against the 444 s and the 287 s rebuild; (3) after
the pull, `docker image ls` lists the build's tag and no `host/repo@digest` name, and no `pullcfg-*` directory is
left under the cell's `share` work directory; (4) the daemon's `docker pull` output of a first shard shows which
layers it downloaded: if all of the base's do, the host's blobs and the pushed ones differ (check
`build.pr_image.zstd_converted` is gone from the pusher's log and compare the layer digests of the host's
`docker save` with the store's manifest); (5) the store's access log for the claim's token shows only the
claim's own repository.
