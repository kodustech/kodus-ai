# Host providers: where Runs execute

> Status (checked against code 2026-12-04): partial. The HostProvider port, pools schema, placement, kcf tokens, runtime-fleet with perRun hosts, `apply`, the agent37 adapter and the template pipeline are built; the `pooled` loop, the AWS and bare-metal adapters and the fleet screens are not. The first image provider, boat, was removed on 2026-12-04; agent37 is the only one.

Design of 2026-11-17, revised the same day for the first image provider and again on 2026-12-04 for agent37 (section 13 says what is built). It answers one requirement: the owner chooses where Runs execute and mixes places freely (agent37
now; AWS, bare metal or another cloud later, each as an adapter), and a self-hosted customer keeps
running our cell on their own hosts, air-gapped, with no third party. Line references are to the code of
2026-11-17. Terms are in [glossary.md](glossary.md); "warm pool" there means machines
inside one cell, so this document says **host pool** and **warm host** for the layer below it.

## 1. Summary

```mermaid
flowchart LR
    subgraph CP["Control plane (apps/runtime, TS)"]
        W["runtime-worker<br/>DBOS Runs"] -- "reserve a cell (pools in order);<br/>no bound cell: demand row" --> DIR[("Runtime Postgres<br/>cells, claims, host pools,<br/>hosts, demand, templates")]
        H["runtime-hub<br/>cells' mTLS WebSocket"] --> DIR
        F["runtime-fleet (new)<br/>reconcile loop + DBOS host workflows"] --> DIR
        F -- "mint kcf_ token, retire a host's cell<br/>(internal mTLS, fleet CN only)" --> H
    end
    F -- "HostProvider port<br/>(provider credentials live only here)" --> P2["agent37 API (built)"]
    F -. "later: an adapter + the pooled loop" .-> P3["AWS EC2 / bare metal"]
    P2 -. "one VM per Run, from the<br/>environment's template" .-> B["agent37 VM<br/>cell + gVisor"]
    B -- "outbound mTLS" --> H
    S["customer host (static pool)<br/>registered by hand"] -- "outbound mTLS" --> H
```

- Three layers, three owners: **placement** chooses a cell (worker and hub, TS), the **host provider** makes and
  removes the Linux hosts cells run on (new `runtime-fleet` process, TS), the **isolation driver** makes machines
  inside a cell (Go, unchanged).
- A **host pool** names a provider, a provider-specific **host class**, labels, an admission list and a **lifecycle**:
  - `perRun` (built, the agent37 profile): one host per Run. The controller creates it when a Run asks for room, the cell
    on it serves only that Run, and the controller deletes it when the Run is done. agent37's auto-sleep is the
    dead-man switch. Nothing is kept warm unless the pool sets `perRun.warm` (section 7.0.1), nothing is consolidated. An environment's own setup and a suite shard get a
    host the same way, bound to `setup:<org>/<hash of the setup key>` and `suite:<org>/<suiteRun>/<shard>`: with only
    agent37 pools there is no other machine for them, and customer code never runs on a static cell it was not sent to.
  - `pooled` (documented, not built): long-lived hosts shared by Runs, with `min`/`max`/`warm`, consolidation, drift
    and drain for scale-in (sections 7.1 and 7.3). This is what AWS and bare metal need later; adding
    them is an adapter plus the `pooled` loop, nothing else.
  - A `static` pool has no controller: hosts registered by a person. Every existing cell is backfilled into one, so an
    air-gapped install runs exactly what it runs today.
- **On agent37, we do not build what agent37 gives.** The environment's template is an agent37 **template** (a saved
  snapshot of a VM, with its whole data disk) made from a setup host that booted only the default branch (S-52): the
  cell, the baked images and the seeded data. It replaces the shared bake registry and warm hosts in the cloud. Run hosts
  are never snapshotted and are deleted after the Run.
- Every cell belongs to exactly one pool, bound by the hub from the registration token, never stated by the cell. A
  Run's base and PR stay in one pool; on a `perRun` pool they share the Run's one host, unless the pair does not fit
  one (next paragraph).
- **A pair that does not fit one host gets a host per side.** Placement (`candidatePools`) compares the two sides'
  memory (both running at once) with what the pool's host class holds less the cell's reserve
  (1024 MB, `-memory-reserve-mb`). Memory is the hard limit; CPU is soft and never splits a pair: a side that asks more
  CPUs than the host has runs on the host's CPUs, slower (the cell clamps it, `size.go` `grantedCPUs`), as Kubernetes
  throttles CPU over its limit and OOM-kills on memory. The controller writes the class's memory and CPUs from the provider adapter
  (`describe`) into the pool status on each pass. When the pair fits, or the class is unknown, the key stays
  `run:<org>/<run>`. When it does not, each side is bound to `run:<org>/<run>/base` and `run:<org>/<run>/pr`, so each
  has its own demand row and its own `perRun` host, both started from the environment template as before. The hub's
  fleet token route and the cell's bound-key pattern accept the two shapes; host retirement is per host (the key is
  opaque to it), so both hosts are retired when their claims end, and both demand rows lapse by their own expiry. This
  narrows "base and PR share the Run's one host": the Run still stays in one pool, and the Decided items that a host
  serves one Run of one org and that a base is never built from the PR hold. Per-side keys need a cell base
  that carries the new bound-key pattern.
- One enrollment everywhere: a single-use, short-lived `kcf_` token per host, bound to pool, host and the Run, delivered
  by the provider's own channel (agent37's instance `env`). Provider credentials never reach a host.
- The cell, its isolation driver, the reset in under a second inside the host, and the product are unchanged.
- Which orgs run is decided in the product (release track and plan); an agent37 pool admits every org its scope admits unless it names orgs in `admission.allowOrgs`.

## 2. What exists

| Piece | Where | State |
| --- | --- | --- |
| Cell choice for the worker | `apps/runtime/src/shared/persistence/cell-directory.ts:234` `reserveCellFor` | Eligible = connected, heartbeat in 30 s, `owner = 'kodus' OR org_id = $1` (`:100`); ordered by the environment's pool cell, own cells, spread, free slots (`:146`); refusals `no_capacity` with `hosts` and `nextFreeAt`, `org_capacity`, `size_unavailable`, `isolation_unavailable`, `backend_unavailable` (`:46-62`) |
| Same backend for both sides | `cell-directory.ts:106` `sameBackend`, `:112` `SIBLING_BACKEND_SQL` | The other side's driver and isolation fix this side's |
| Physical admission (both sides on one cell, or one host per side when the pair does not fit) | `apps/runtime/src/shared/admission/physical-admission-directory.ts:40` | Opt-in (`RUNTIME_DURABLE_ADMISSION`); reasons in `admission-contract.ts:41` |
| Memory admission on the hub | `apps/runtime/src/hub/claims/cell-memory.ts:9` (ADR-070) | The replica holding a cell admits by committed MB, at the claim's requested size; a Run's base only at the ready size when its image is pinned to a bake (`bootsBake`, `claim.service.ts` `admitMemory`). `runtime_claims.memory_mb_ready` is the figure at admission, never what the cell later enforces (no frame carries it back) |
| Capacity wait shown to users | `libs/runtime/run/run-projection.ts:122`, `apps/runtime/src/worker/env/hub-environment-runtime.ts:279` | `hosts`, `cap`, `nextFreeAt` |
| Cell sessions and cells | `apps/runtime/src/shared/persistence/runtime-schema.ts:15` (`runtime_cell_sessions`), `:71` (`runtime_cells`), `:89` (`runtime_cell_tokens`) | No pool, no host, no cordon column |
| Registration | `libs/runtime/contracts/cell-token.ts:13-16` (topologies `hybrid`, `self_hosted`; 15 min), `apps/runtime/src/hub/http/public-cell.controller.ts:29`, `apps/runtime/src/hub/enrollment/cell-identity.service.ts:103` | Org owner mints a `kcr_` token; the hub binds org and topology, signs a 24 h clientAuth certificate |
| Kodus-owned cells | `apps/runtime/src/shared/config.ts:279` `RUNTIME_MANAGED_CELLS`, `cell-identity.service.ts:153` | A static map of cell id to pinned serial in the hub's config |
| Hello | `libs/runtime/protocol/messages.ts:725` | Carries `driver`, `isolation`, `regions` (`:730`, sent by the cell, `cmd/cell/main.go:198`, read by nothing in `apps/runtime/src`), `owner`, `capabilities` |
| Isolation port | `apps/runtime-cell/internal/driver/driver.go:41` `Capabilities`, `:417` `MachineDriver` | `dockergvisor` (product Runs), `microvm` (`RunsEnvironments = false`, `internal/drivers/microvm/microvm.go:689`), `k8ssandbox` and `awsec2` (frozen out of this tree) |
| Host prices | `libs/runtime/api/domain/run-cost.ts:62-80` (`MAX_USD_PER_HOST_HOUR`, `OwnHostPrice`), `API_RUNTIME_CELL_PRICES` (`libs/runtime/api/domain/ports.ts:107`), org `machineUsdPerHostHour` (`libs/runtime/api/application/use-cases/settings.use-cases.ts:170-184`) | One price per org for its own cells; Kodus cells priced from config |
| Cloud fleet | an OpenTofu `aws-cell` foundation, frozen out of this tree with `awsec2` | Network, IAM and KMS foundation only, no EC2 instances, image bake or working cell, never applied |
| Who may call a cloud API | `docs/runtime/architecture.md:51` | The runtime-worker never "dials a cell, a cloud API or SSH" |

The P5 phase of [isolation-architecture.md](isolation-architecture.md) planned "EC2 cells with KVM, autoscaling on the
pool, templates in the object store". The nested-virtualization spike settled the host type for Runs: nested
`m8i`/`c8i` hold Run-shaped load with no VM-entry failure, and a small warm pool beats a fresh instance per Run, which
pays 1.5 to 2 minutes before its base side is ready (the Firecracker spike,
round 3). The first image provider (boat, 17/11; removed 2026-12-04, replaced by agent37 because its host start was too slow) was used as a **host** for our cell, never as the
sandbox, and agent37 is used the same way: its VM gives root, and its network policy is a second fence behind the cell's, never the only one.

## 3. Patterns, and what we take

| Pattern | What it does | We take | We leave | Source (read 17/11) |
| --- | --- | --- | --- | --- |
| Kubernetes controller | A non-terminating loop moves current state toward a spec; "controllers that interact with external state find their desired state from the API server, then communicate directly with an external system" | The fleet controller is a level-triggered loop over Postgres rows (desired) and provider lists (current); it reports status back to rows other loops read | A Kubernetes API server: the Runtime has Postgres and DBOS already | [kubernetes.io controller](https://kubernetes.io/docs/concepts/architecture/controller/) |
| Cluster API infrastructure provider | Core owns Machine and MachineSet; a provider implements `InfraMachine` + `InfraMachineTemplate` with a provider ID, "initialization completed", conditions, and a delete path behind a finalizer | The split: core (pools, hosts, drain, health) knows nothing of a provider; a provider implements one small contract and reports `providerId`, `provisioned`, addresses and conditions; terminal failures are conditions, not special states | CRDs, clusterctl, the bootstrap-provider split (our bootstrap is one: the cell enrollment) | [CAPI InfraMachine contract](https://cluster-api.sigs.k8s.io/developer/providers/contracts/infra-machine) |
| CAPI MachineHealthCheck | Remediate a machine whose condition holds past a timeout, with `nodeStartupTimeout` (10 min) and `unhealthyLessThanOrEqualTo` short-circuit | Registration timeout and heartbeat-loss timeout per pool; stop remediating when too many hosts of a pool are unhealthy at once | Remediation templates | [CAPI health checking](https://cluster-api.sigs.k8s.io/tasks/automated-machine-management/healthchecking) |
| Metal3 BareMetalHost | An inventory of physical hosts through `registering`, `inspecting`, `available`, `provisioning`, `provisioned`, `deprovisioning`, `externallyProvisioned` | The `baremetal` adapter's host states, and `externallyProvisioned` as the shape of a host a person installed | Ironic, BMC drivers in our code (a bare-metal provider's API or PXE does it) | [Metal3 state machine](https://book.metal3.io/bmo/state_machine) |
| Karpenter NodePool / NodeClass | Pool = constraints, limits, weight, disruption; NodeClass = provider-specific launch settings; drift by a template hash; finalizer + taint + drain; consolidation with `consolidateAfter`; budgets; `expireAfter` + `terminationGracePeriod`; repair stops above 20% unhealthy; a capacity error is cached 3 minutes per offering | HostPool and HostClass, weights for failover, `limits`, drift by spec hash, cordon then drain then delete, `consolidateAfter`, a disruption budget, a maximum host lifetime, the 20% repair breaker, an unavailable-offering cache | Bin-packing simulation (our unit is one Run on one cell, admitted by memory), spot-to-spot consolidation | [NodePools](https://karpenter.sh/docs/concepts/nodepools/), [Disruption](https://karpenter.sh/docs/concepts/disruption/) |
| Nomad autoscaler target plugins | A target plugin is two calls, `Status` and `Scale`; the ASG target drains a node with a deadline and picks `least_busy` | The port stays small and the policy stays out of it; scale-in picks the least busy host and drains with a deadline | Agent-side APM plugins: our demand is in our own tables | [Target plugins](https://developer.hashicorp.com/nomad/tools/autoscaling/concepts/plugins/target), [aws-asg](https://developer.hashicorp.com/nomad/tools/autoscaling/plugins/target/aws-asg) |
| GitHub ARC runner scale sets | A listener sees queued jobs and patches the desired count; each runner registers with a **just-in-time** single-use config | Scale on queued demand, not CPU; a JIT, single-use, per-host registration | Ephemeral host per job: a Run costs minutes of boot that a warm host does not pay | [ARC](https://docs.github.com/en/actions/concepts/runners/actions-runner-controller) |
| RunsOn warm pools | Hot and stopped standby instances; a 30 s reconciler; a spec hash tags each instance and outdated ones are replaced; ordered rebalance (terminate errors, dangling, outdated first to free quota, then create, then trim); instances running a job are never terminated; overflow cold-starts | `warm` and `stopped` targets, the spec hash, that rebalance order, "a host with a live claim is never a victim", overflow to cold create | Spot by default | [RunsOn warm pools](https://runs-on.com/docs/performance/warm-pools/) |
| Buildkite Elastic CI Stack | `MinSize`, `MaxSize`, `InstanceBuffer`, `ScaleInIdlePeriod` (600 s), scale-in cooldown (3600 s), instances self-terminate when idle, `DisconnectAfterUptime`, nested virtualization on c8i/m8i | Idle period and cooldown as pool fields; a maximum uptime; a host that stops itself when the control plane is gone (dead-man switch) | Lambda scaler per queue | [Elastic CI parameters](https://buildkite.com/docs/agent/self-hosted/aws/elastic-ci-stack/ec2-linux-and-windows/configuration-parameters) |
| EC2 Auto Scaling warm pools | Stopped warm instances with lifecycle hooks; "Amazon EC2 Auto Scaling does not wait for user data to finish running" before it stops the instance | Why the AWS adapter launches instances itself (below) and why a host enrolls only after it leaves standby | ASG as the scaler | [ASG warm pool lifecycle](https://docs.aws.amazon.com/autoscaling/ec2/userguide/warm-pool-instance-lifecycle.html) |

## 4. Layers and ports

### 4.1 Who owns what

| Layer | Question it answers | Lives in | Owner (writer of its state) | Never |
| --- | --- | --- | --- | --- |
| Placement | Which cell takes this claim, among the pools the Run may use | Rules: new pure library `libs/runtime/placement`. Execution: `shared/persistence/cell-directory.ts` and `shared/admission/physical-admission-directory.ts` (worker), the hub's refusal before admission | Hub writes `runtime_cell_sessions` and `runtime_cells`; the worker writes only its reservation (`cell-directory.ts:156`) and the demand row (5.4) | Calls a provider; starts a host |
| Host provider port and fleet controller | How many hosts each pool has, and which ones | New process **runtime-fleet**, `apps/runtime/src/fleet/`; the port and the pure rules (desired count, victims, breaker, rate budget) in new `libs/runtime/fleet` | runtime-fleet writes `runtime_host_pools.status`, `runtime_hosts`, `runtime_host_events` | Talks to a cell; decides a verdict; reads product Git credentials |
| Isolation driver | Which machine boots a claim on this host | `apps/runtime-cell/internal/driver`, `internal/drivers/*` | The cell | Knows which provider made its host |

Why a separate process and not the worker or the hub. The architecture forbids the worker any cloud API
(`architecture.md:51`), and the hub "runs no workflow logic" (`apps/runtime/src/hub/AGENTS.md`). A third process is
also the only place a provider credential can live with nothing else beside it: its own IAM role on AWS, its own
API key for agent37, and its own client CN at the hub. It follows `apps/runtime`'s layering: `src/fleet/` imports
`shared/` and `libs/*`, never `hub/` or `worker/` (a new rule in `apps/runtime/AGENTS.md` and a case in
`shared/module-resolution.spec.ts`). It is a TypeScript control-plane component, like the hub and the worker (ADR-045
to 048: TS for control, Go for data). Its durable steps are DBOS workflows in its own DBOS application and system
database; the reconcile loop itself is a plain timer under a `DistributedLocks` lock (`shared/persistence/locks.ts:10`),
so one replica decides at a time.

### 4.2 The host provider port

The port is the CAPI infrastructure contract cut to what a host needs. A provider adapter is a class in
`apps/runtime/src/fleet/providers/<kind>/`; the interface and its error types are in `libs/runtime/fleet` (pure, no I/O).

```ts
// libs/runtime/fleet/host-provider.ts (design sketch, not code to copy)
interface HostProvider {
  readonly kind: 'static' | 'fake' | 'agent37' | 'aws' | 'baremetal' | string;
  /** What hosts of this class can do and cost, from the class alone (no API call when it can be avoided). */
  describe(cls: HostClass): Promise<HostClassFacts>;   // vcpu, memoryMb, diskGb, arch, kvm, usdPerHour (+ source, at), startsWarm
  /** The account's limits now: hosts or memory awake, starts per window, remaining; null when the provider has none. */
  quotas(cls: HostClass): Promise<ProviderQuotas | null>;
  /** Idempotent by clientToken: a retry returns the same host and never bills a second one. */
  create(req: { hostId: string; clientToken: string; cls: HostClass; bootstrap: BootstrapPayload; tags: HostTags }): Promise<ProviderHost>;
  get(providerId: string): Promise<ProviderHost | null>;
  /** Every host carrying this installation's fleet tag, all pages; the orphan pass reads it. */
  list(tags: Pick<HostTags, 'installation'>): Promise<ProviderHost[]>;
  /** Optional parts, declared in describe(): stop/resume for stopped warm hosts, image() for the template pipeline. */
  stop?(providerId: string): Promise<void>;
  resume?(providerId: string, bootstrap: BootstrapPayload): Promise<ProviderHost>;
  image?(req: { fromHost: string; name: string }): Promise<HostImageRef>;
  /** Idempotent: a host already gone is success. */
  destroy(providerId: string): Promise<void>;
}
type ProviderHost = { providerId: string; state: 'pending' | 'running' | 'stopped' | 'gone' | 'failed';
                      addresses: string[]; region: string; tags: HostTags; conditions: Condition[] };
type ProviderError = Throttled /* retryAfterMs, window */ | QuotaExceeded | CapacityUnavailable /* offering */
                   | InvalidClass | Unauthorized | Transient;
```

Rules every adapter keeps, checked by one conformance suite (`libs/runtime/fleet/testing.ts` `describeHostProviderConformance`, run against
a fake and against each adapter's recorded responses):

- `create` with the same `clientToken` twice yields one host. A lost answer is retried with the same token, never a
  new one (EC2 `ClientToken`, as the frozen `awsec2` driver did; agent37 has no idempotency key, so its adapter finds the instance tagged with the host id before it creates).
- Every host is tagged with the installation, the pool and the host id, and `list` finds it by the installation tag
  across every page and region the class names.
- `destroy` of a gone host succeeds; `destroy` never takes a host without this installation's tag.
- Errors are typed. `Throttled` and `QuotaExceeded` feed the rate budget, `CapacityUnavailable` the offering cache,
  `Unauthorized` and repeated `Transient` the circuit breaker.
- Fork, snapshot and stop/resume are optional parts named in `describe`, never methods a provider stubs (the cell's
  own rule for drivers: `driver.go:415-416`).

`fork` is deliberately not in the port's core. Our hosts hold a cell identity and claim data, so a copy of a running
host is never a way to make another: the template pipeline (section 8) saves the disk of a host that never enrolled
(`images.save`) and hosts start from that.

### 4.3 The isolation driver port (unchanged)

The cell keeps `internal/driver` as is. What the host layer needs from it is already in the hello: driver,
isolation, `capabilities.kvm`, `arch`, `maxClaimSize`, and the memory a cell may commit in each heartbeat. One cell per
host; a host's class says which backend its cell runs:

| Host | Backend | Why |
| --- | --- | --- |
| agent37 VM (no systemd; `hostinit` runs the units) | `docker-gvisor` (pool labels `backend: docker-gvisor`, `isolation: sandboxed-container`) | Root inside the agent37 VM is agent37's tenant boundary, not ours: the PR must sit inside the cell's isolation, with our nftables and egress on the host. No microVM pool exists on agent37 now (the Firecracker test pool went with boat) |
| EC2 `m8i`/`c8i` with `NestedVirtualization=enabled` | `microvm`, `docker-gvisor` as fallback | The spike's recommendation; gVisor stays while microVMs do not run environments |
| Bare metal | `microvm` or `docker-gvisor` | KVM without nesting; round 2 found no VM-entry failures at density on `.metal` |
| Customer host (static) | `-isolation-backend auto` (`internal/isolation/choose.go:31`) | Today gVisor on every host |

### 4.4 Placement

Placement stays where it is and gains pools. The hub derives a cell's pool from its `runtime_cells` row at hello and
writes it to `runtime_cell_sessions.pool_id`, so the directory filters without a join and the cell never states it.
Changes:

- `ELIGIBLE` (`cell-directory.ts:100`) also requires `cordoned_at IS NULL` and `pool_id = ANY($pools)`, the pools the
  placement policy allows for this claim, in order (section 6).
- `sameBackend` (`:106`) becomes the **class** of the sibling: `pool_id`, `driver` and `isolation`. Base and PR never
  span pools, even pools of the same provider, because two pools may differ by kit, host type or region.
- A refusal names the pool it was about: `no_capacity` gains `pool` and, when the controller has a host on its way,
  `hostReadyAt` (the controller's estimate) next to `nextFreeAt`.
- The physical admission path (`physical-admission-directory.ts:40`) takes the same pool list and cordon filter, so the
  two paths never disagree (the gap `isolation-architecture.md` already notes for isolation). A pair that does not fit
  one host splits there too: the worker's client asks the directory (`splitsSides`), then reserves one side at a time
  (a request of one member, `run:<org>/<run>/<side>`), each on the host bound to it, and holds one ticket per side (the
  base's, with the PR's as `sibling`; the hub and the directory only ever see one). Both sides are always asked, so both
  hosts are demanded at once; while one has no host the Run waits (`no_capacity`, retryable) and the side that has its
  host gives it back, so a side never ends `pair_too_large` while its host starts. Both sides stay in the first perRun
  pool (the only candidate), hence on one backend. On a side's host the hub reserves one claim, not a pair (nothing is
  set aside for the other side), and the ticket's `size` is the whole host's grant, which the side's acquire must ask
  (`sizeOnOwnHost`, as on the legacy path).

## 5. Declarative pools

### 5.1 The objects

The schemas are zod in `libs/runtime/fleet/pool.ts` (`HostPoolSchema`, `HostClassSchema`, `PoolLifecycle`). The
agent37 profile:

```yaml
# A HostPool: what placement and the controller read. Provider-neutral.
kind: HostPool
name: agent37-us-perrun
scope: kodus                 # kodus (shared, every org it admits) | org:<organizationId> (that org's own hosts)
provider: agent37
hostClass: agent37-4x32-cell
lifecycle: perRun            # perRun: one host per Run, deleted after it | pooled: long-lived shared hosts (not built)
labels:
  backend: docker-gvisor
  isolation: sandboxed-container
  arch: x86_64
  tenancy: run               # perRun hosts serve one Run of one org
weight: 100                  # higher first, when several pools may take a Run
# admission: { allowOrgs: [<org id>] }   # optional: restrict the pool to named orgs
perRun:
  bootTimeoutSeconds: 900    # create to the provider reporting the host running (agent37 boots measured 6 s to 11 min)
  roomWaitSeconds: 2100      # a create waits this long for room (full account, no machine) before the host fails; the Run queues meanwhile
  registrationTimeoutSeconds: 600   # running to the cell's first hello; past it the host is replaced once, then destroyed
  maxRunMinutes: 120         # a host older than this is destroyed even if the Run still asks for it
health: { maxConsecutiveFailures: 3 }        # creates that failed in a row before placement skips the pool
price: { usdPerHostHour: 0.10, source: list }   # 4 vCPU / 32 GB at $0.0877/h plus 100 GB of disk at $0.09 per GB per month
```

```yaml
# HostClasses: what only the provider reads. One per provider kind.
kind: HostClass
name: agent37-4x32-cell
provider: agent37
agent37:
  size: 4x32                 # 4x16 | 4x32 | 8x64 (vCPU x GB); the adapter's list price per hour: 0.0493 | 0.0877 | 0.1753, disk apart
  diskGb: 100                # 20 to 100 (agent37's most); the data disk the images, build state and cell work dir live on
  region: us                 # us | eu
  ttlSeconds: 7200           # dead-man: the auto-sleep idle timeout (600 to 86400), extended by the host workflow while the Run lives
  deleteAfterSleepSeconds: 3600   # agent37 deletes a host this long after it sleeps (3600 to 86400), with no fleet alive
  base: kodus-cell-<release>      # the cell base template a host starts from when its environment has no template
  network:                   # optional; absent: open egress
    allow: [registry.example.com, "*.example.org", 203.0.113.0/24]   # domain, *.domain, IPv4, IPv4 CIDR; 1 to 100 entries, no IPv6
  # `from` is not here: each Run host starts from its environment's template (section 8.2)
```

A `pooled` pool adds `capacity: { min, max, warm, stopped }` and `disruption` (`consolidateAfter`, `expireAfter`,
`drainTimeout`, `budget`), and the AWS and bare-metal classes keep the shapes below. The schema accepts them so a
later adapter needs no schema change; the controller ignores them until the `pooled` loop exists.

```yaml
kind: HostClass
name: aws-m8i-2xl-use2-r42
provider: aws
aws:
  region: us-east-2
  instanceTypes: [m8i.2xlarge, c8i.2xlarge, m8id.2xlarge]  # one CPU fingerprint across them (spike round 3)
  nestedVirtualization: true
  threadsPerCore: 1
  image: { ssmParameter: /kodus/runtime/cell-ami/r42 }
  subnets: [<subnet ids of the AWS foundation>]
  securityGroups: [<the cell group>]
  instanceProfile: <cell host role, nothing but ECR pull and its logs>
  stateVolume: { type: gp3, sizeGb: 150 }
  imds: { tokens: required, hopLimit: 1 }
  capacityType: on-demand
---
kind: HostClass
name: metal-rack-a
provider: baremetal
baremetal:
  inventory: [{ name: rack-a-01, mac: "…", address: 10.0.0.11 }, …]
  provision: pxe             # pxe | api:<provider> | none (installed by a person, Metal3 externallyProvisioned)
---
kind: HostClass
name: acme-hosts
provider: static             # hosts register by hand with Settings → Runtime → Cells; nothing to create
```

### 5.2 Where pools are stored and who edits them

The runtime state is three tables in the Runtime database, created by new `RUNTIME_MIGRATIONS` entries
(`shared/persistence/runtime-schema.ts`):

| Table | Writer | Readers | Holds |
| --- | --- | --- | --- |
| `runtime_host_pools` | runtime-fleet (`apply` for spec with its class, the loop for status); the hub inserts static pools at registration | worker (placement), hub (pool of a cell), API (screens, read-only role) | scope, provider, lifecycle, spec jsonb (pool and class), `spec_hash`, `cordoned_at`, status: `scalable`, failures, last error |
| `runtime_hosts` | runtime-fleet | API (read-only), hub (link to the cell), worker (`cell_base`, to never compare a Run's sides on different cells) | host id, pool, provider id, state, bound key, `usd_per_hour`, `cell_base` (the base the machine was made from), timestamps, last error |
| `runtime_host_events` | runtime-fleet | API (read-only) | one row per host transition, reason from a closed set |
| `runtime_cells` + `pool_id`, `host_id`, `bound_key`, `cordoned_at` | hub (at registration; cordon through its internal route) | everyone | the cell's pool, its host, whether placement skips it |
| `runtime_cell_sessions` + `pool_id`, `bound_key`, `cordoned_at` | hub (at hello, from the cell row) | worker | as above, for the directory |
| `runtime_pool_demand` | worker (directory, when no bound cell exists); runtime-fleet (host and failure) | runtime-fleet, worker | pool, bound key, org, environment, size MB, since, `expires_at` (2 min, refreshed while the Run waits), host id, failure |
| `runtime_fleet_tokens` | hub (minted for the fleet, burned at registration) | hub | token hash, pool, host, bound key, expiry, use |
| `runtime_env_templates` | runtime-fleet (template step) | runtime-fleet (create `from`), API (read-only: the environment page) | org, environment, fingerprint, input key, provider template name, state, main sha, main commits behind, replaced at |

Who edits:

- **Kodus Cloud.** Pools and classes are files in the infrastructure repository (kodus-infra), reviewed like any
  other infra change, and applied by `runtime-fleet apply -f pools/` from the deploy pipeline. `apply` validates
  (every class resolves, `min ≤ max`, labels from a closed set, prices within `MAX_USD_PER_HOST_HOUR`), writes the
  spec and its hash, and never touches hosts: the loop does. Where the image carries no pool files (Kodus Cloud runs
  the fleet image on ECS), `runtime-fleet apply` with no `-f` reads the same documents from `RUNTIME_FLEET_POOLS`
  (YAML, `---` between documents, JSON accepted), injected from a secret into a one-off task of the fleet task
  definition; same parser and checks, errors name `RUNTIME_FLEET_POOLS#<n>`, the content is never printed, and `-f`
  wins when both are given. A Kodus admin screen may change only `min`, `max`, `warm`
  and `cordoned` at runtime (break glass), recorded as events, and the next `apply` restates the file.
- **Self-hosted.** The installer writes one static pool (`self-hosted`, scope `kodus`, because in a full self-hosted
  install every cell serves the install's orgs) at install time; a customer who wants a cloud pool adds the same files
  to the installer's values and enables runtime-fleet (section 10).
- **Hybrid org (Kodus control plane, customer hosts).** The org's own cells form an implicit static pool,
  `org:<id>/default`, created at the first registration. Settings → Cells gains a pool name on the registration form
  so an org can keep several (for example `office-gpu` and `ci-hosts`); the token binds it.

Drift is a spec hash, as Karpenter and RunsOn do: each host records the hash of its class and pool fields that
shape a host (image, type, kit). A host whose hash differs is replaced through the normal drain, within the pool's
budget. Behavioral fields (`min`, `max`, `warm`, `weight`, disruption) never drift a host.

## 6. Placement policy

### 6.1 Inputs

- **Global rules** (Runtime DB, with the pools, edited like them): an ordered list, first match wins, each matching on
  consumer (`run`, `setup`, `sandbox`), residency, isolation minimum and org, and naming an ordered list of pools.
- **Org preferences** (product Postgres, API-owned, like `machineUsdPerHostHour`): residency (`any`, `eu`, `us`),
  whether the org's own pools come first or only (`own_first`, `own_only`), and whether Kodus pools may take
  overflow. The API copies them into the Run or setup request, so a Run's policy is fixed at trigger time and stable
  across DBOS retries.
- **Pool status** from runtime-fleet: breaker state, `scalable`, `nextHostReadyAt`.

### 6.2 The rule, as a pure function

`libs/runtime/placement` `candidatePools(rules, prefs, pools, status, claim) → { pools: PoolId[]; reason }`:

1. Pools the org may use: its own (`scope org:<id>`) and, unless `own_only`, the Kodus ones whose `admission` admits it.
2. Drop pools whose labels miss the claim: residency (`eu` keeps only `residency: eu`), isolation minimum
   (`contracts/isolation.ts`), backend when a sibling already holds one, arch.
3. Drop pools whose breaker is open (6.4).
4. Order: own pools first when `own_first`; then the first global rule that matches, then `weight`, then price.

The directory then tries the pools in that order in one reservation: the first pool with a free cell wins. When
every candidate is full, what comes back decides between waiting and moving:

| Situation | Answer |
| --- | --- |
| A sibling holds a pool | Only that pool. Full: `no_capacity` (wait). Its cells all gone: `backend_unavailable` (today's card, "run it again"; a new Run places both sides afresh) |
| The first pool is full and `scalable` with `nextHostReadyAt` before the next pool could serve | Wait on the first pool (`no_capacity` with `pool` and `hostReadyAt`); the demand row makes the controller scale |
| The first pool cannot grow (at `max`, quota or rate budget spent, breaker open) | Move to the next pool now; record demand on it |
| No candidate pool | `no_cell` with the reason (`residency_unavailable`, `isolation_unavailable`, ...): a blocker card, not a wait |

### 6.3 Provider rate limits

Placement never calls a provider; the controller owns every provider budget:

- agent37 has no start quota and no fee per start. The account's limit is the **memory awake at once**
  (`memory_limit_gb` of `GET /v1/billing`, raised by top-ups); a stopped or sleeping VM holds none. `quotas()` reads it
  against the memory of the instances that are awake (provisioning through stopping) and answers `canStart: false` when
  the class's memory would not fit or the wallet is past due; `maxActiveHosts` is the limit over the class's memory and
  `startsRemaining` is null in every window.
- A full account is a queue, not a broken pool: the pool stays scalable and placement keeps sending it Runs. Each
  reconcile pass starts only as many hosts as the account holds now (`maxActiveHosts - activeHosts`, none when
  `canStart` is false), a Run's host before a suite shard's, a main baseline's or a shadow's included (`byPriority`; the slot of a Run's host that waits for its template and has no machine yet stays reserved against suite shards, so a baseline cannot take it; a baseline gets room in any pass where no Run is waiting, a suite shard's host waiting for room in its own workflow sends no create while a Run of the pool waits for a machine (`fleet.host.yields_to_run`), and a baseline host already running is not preempted), and the rest of the demand stays open until a
  host ends (log `fleet.pool.waiting_for_room`). When the account itself is what is full, `fleet.pool.account_full` is logged once per change (not per 15 s pass) with `usedGb`, `limitGb`, `needGb`, `pastDue`, `awakeCount` and `awake` (at most 10 instances, largest first: `providerId`, `name`, `status`, `memoryGb`), counted account-wide, so another app's instance shows too; it is logged again after the account had room. agent37 counts `provisioning`, `starting`, `restarting`, `updating`, `waking`, `running` and `stopping`; `sleeping` and `stopped` never count (billing.md; `waking` and `provisioning` are counted conservatively, unverified against agent37). A create that still finds the account full (another replica took the
  room) is refused `instance_limit_reached`, and a provider with no machine to give answers `capacity_unavailable`; each waits
  (15 s, or the provider's own wait) and tries again, outside `createAttempts`, until the pool's room deadline
  (`perRun.roomWaitSeconds`, 2100 s when absent, counted from when the host is asked for; `per-run-host.ts`, `ROOM_CODES`).
  The Run waits in the queue meanwhile (phase `capacity`), and the host's boot and registration deadlines count from when the
  create went through. A room wait that ends at the deadline fails the host `provider_unavailable` but is not counted by the
  breaker (a full account is not a broken pool); a host whose Run stopped asking ends without a create (log
  `fleet.host.waiting_for_room` per refused create). A pool whose breaker is open or whose start budget is spent
  (`status.reason` `breaker_open`, `rate_budget`) stays a placement candidate (`PoolView.recovering`): a Run placed on it waits as a
  demand until the fleet can start its host.
- Two clocks per host (`per-run-host.ts`: `waitRunning`, `waitRegistered`). The boot budget (`bootTimeoutSeconds`, 900 s when absent)
  counts from when the host is asked for and covers the create and the provider's boot; past it the host fails
  `registration_timeout` with no replacement. The registration window (`registrationTimeoutSeconds`) and the repair threshold count
  from when the provider reports the host running, so a slow boot never eats them. The enrollment token is minted for both
  (`roomWaitSeconds + bootTimeoutSeconds + registrationTimeoutSeconds`, capped at 1 h by the ledger, which is why `roomWaitSeconds` is clamped). Measured on dev 2026-12-05: agent37 reports
  `running` within seconds of the guest kernel starting; 4 of 39 boots took 7 to 11 min, and each of those hosts had been failed at a
  deadline counted from the create, its cell then refused `expired`.
- agent37's `rate_limited` and `instance_saturated` map to `throttled`, with its `Retry-After` when it sends one: the
  controller retries after the wait, never earlier. A create with no room (`no_capacity`) waits 60 s when agent37 names none.
- A token bucket per provider account and window is kept for a provider that publishes starts, seeded from its own
  numbers (`startsRemaining`); EC2's request-rate limits are handled with its retry headers.
- With hosts as the unit, starts are rare: a host serves Runs for hours. The limit that matters is `max`, and on agent37
  the memory the account may have awake.
- When a pool's start budget is spent, its status says `scalable: false` with the reason (`rate_budget`), and
  placement moves new Runs to the next pool (6.2).

### 6.4 Circuit breaker per pool

Closed → open after 3 consecutive failed creates, or 2 hosts that miss `registrationTimeout` within 15 minutes, or
any `Unauthorized`. Open: no creates, `scalable: false`, placement skips the pool for new Runs; Runs already on it
keep it. Half-open after 5 minutes: one create; a host that registers closes the breaker. A `no_capacity` (agent37; 60 s when it names no wait) or an EC2 insufficient-capacity error marks that offering unavailable for 3 minutes
(Karpenter's cache) without opening the breaker: the next instance type in the class is tried first.

### 6.5 A Run placed across two pools' failover

```mermaid
sequenceDiagram
    participant W as runtime-worker (acquire step)
    participant D as directory (Postgres)
    participant F as runtime-fleet
    participant P as agent37
    participant H as hub
    W->>D: reserve base: pools [agent37-us, aws-use2]
    D-->>W: agent37-us full, scalable, hostReadyAt t+90s → wait (demand row)
    F->>D: reconcile: demand on agent37-us
    F->>P: create (instance tagged with the host id)
    P-->>F: 201 once the VM runs
    Note over P,H: host boots from the template, enrolls with its fleet token
    H->>D: cell registered, pool agent37-us, session connected
    W->>D: reserve base again
    D-->>W: cell c1 (agent37-us)
    W->>D: reserve pr: sameClass(base) → only agent37-us, same backend
    D-->>W: cell c1 or c2 (agent37-us)
    Note over F,P: had create failed 3 times, the breaker opens and the next reserve goes to aws-use2 for a new Run
```

## 7. The fleet controller

### 7.0 The `perRun` lifecycle (built)

```mermaid
sequenceDiagram
    participant W as runtime-worker (acquire step)
    participant D as Runtime Postgres
    participant F as runtime-fleet
    participant H as hub (internal, fleet CN)
    participant P as agent37
    participant C as cell on the agent37 VM
    W->>D: reserve base: pools [agent37-us-perrun, ...], bound key run:<org>/<run>
    D-->>W: no cell bound to the Run: demand row (2 min, refreshed) → no_capacity {pool, hostStarting}
    F->>D: reconcile (15 s, under the fleet lock): demand with no host
    F->>F: start DBOS workflow fleet.perRun:<hostId> (hostId derived from pool + demand key)
    F->>D: host row requested (before any call)
    F->>H: POST /internal/fleet/registration-tokens {hostId, poolId, boundKey}
    H-->>F: kcf_… (single use, TTL = registrationTimeout)
    F->>P: POST /v1/instances {template: environment template, type: vm, resources, metadata (installation, pool, host), env: KODUS_ENROLL, network, auto_sleep, idle_timeout_seconds, auto_delete_seconds}
    P-->>F: 201 once the VM runs (the create waits)
    C->>H: cell register (reads and deletes the bootstrap file): pool, host, bound key from the token
    F->>D: wait for the cell's session (registrationTimeout)
    W->>D: reserve base again → the bound cell; reserve PR → same pool, same cell
    loop while the Run asks (demand row) or holds a live claim, at most maxRunMinutes
        F->>P: PATCH /v1/instances/{id} {idle_timeout_seconds}, then a request to the host's URL (extend)
    end
    opt something went wrong on the host
        F->>P: POST /v1/instances/{id}/exec (journalctl, dmesg), redacted lines to the fleet's stdout
    end
    F->>H: POST /internal/fleet/hosts/{hostId}/retire (cordon + revoke the cell)
    F->>P: DELETE /v1/instances/{id}, then GET until gone
    F->>D: host terminated
```

- **The worker never calls a provider.** It writes one demand row per waiting Run (`runtime_pool_demand`, keyed by
  pool and bound key) inside the reservation, and keeps today's capacity wait. The fleet acts on the rows.
- **One DBOS workflow per host** (`fleet.perRun:<hostId>`, in the fleet's own DBOS application): create, wait for
  registration, serve, destroy. Each outside call is a step; a restart resumes the workflow; the provider create
  finds the host's instance by its tag first, so a retry never makes a second one.
- **Serve until nothing needs the host.** (An environment setup's host, `setup:` key, is first offered to the template build and kept while
  it holds the host, section 8.2.4.) The host stays while its demand is live, while a claim is held on it, and
  while a released PR-side builder still pushes the PR image from it (a pending `runtime_pr_images` row whose builder
  claim on the host was released after its boot, within the hub's `PR_IMAGE_PUSH_HOLD_MS`). The cell pushes after the
  release, and the Run's suite shards wait for that image: a host destroyed when its Run stopped asking ended the push.
  The hold gives way to a Run that waits for room: while a live Run demand (`run:` key, no host made for it) is open in the
  host's pool, the host is destroyed (reason `served`) without waiting for the push, the pending PR image row is marked
  `failed` with reason `host_released_for_waiting_run` (so the shards' wait for it ends at once, as it does for any failed image),
  and `fleet.host.push_released` is logged. Per-run hosts are never rebound, so the waiting Run gets room only that way (measured
  on dev, 2026-12-05: a one-host pool held for 14 min by a push only a suite reads; the waiting Run ended `capacity_timeout`).
  With no Run waiting the hold is kept as before. Written by the fleet (`abandonPrPushesOnHost`), the one place outside the hub
  that writes `runtime_pr_images`: the hub's own sweep would fail the row only when the hold ends.
- **A Run's host that is still booting is given back when its Run stops asking.** While the host is created, booting or waiting
  for its cell, a `run:` host whose demand is no longer live (the Run gave up or ended) is destroyed at once instead of at ready.
  A suite shard's or warm host's key is not read. Suite engine note: a PR-side shard that awaits the PR image and finds it
  `failed` is refused with `prImageUnavailable` and the suite's `notRunCause`; it does not build the PR itself.
- **Destroy on any failure.** A provider error, a registration timeout, a missing template, or the Run gone: the
  workflow retires the cell, destroys the host and marks the demand row failed with a reason from a closed set. The
  directory turns a failed demand into `host_unavailable` naming the pool, so the Run gets a blocker card instead of
  waiting to its 45 minutes. Every create the provider turns down logs `fleet.host.create_refused` (host, attempt, the
  error kind, the provider's code and HTTP status), so a host that fails `provider_unavailable` says what the provider answered.
  A create whose answer is lost (agent37's create waits at most 90 s, well inside the 180 s registration window) may still have made
  the host: after a retryable refusal the workflow asks the provider for the host it already made (`findByHost`, optional; agent37
  matches its installation and host metadata) and adopts it, logging `fleet.host.adopted` (host, provider id, attempt). The adopted host
  goes on to the running wait and registration as any created host; no second host is made.
- **Repair once, replace once (built).** A cell whose first start failed because a unit it requires (enroll, injector, egress, docker)
  failed stays down: systemd's `Restart=on-failure` does not cover a start failed by a dependency (measured on dev, 2026-12-03, on the previous provider (boat, removed 2026-12-04): about 3 to 5% of hosts;
  healthy hosts register at p50 163 s, p99 439 s). A host that is `running` but not registered after `perRun.repairAfterSeconds` (360 s by
  default, below `registrationTimeoutSeconds`) gets one repair through the provider's `exec` (step `repair`): `systemctl --failed`, then
  `systemctl reset-failed` and `systemctl start --no-block kodus-cell.service`; it logs `fleet.host.repair` (host, provider id, bound key, the
  failed unit names, `ok`) and keeps waiting. The repair first reads the cell's own journal (`journalctl -u kodus-cell.service -n 200 -o cat`,
  which hostinit answers too, each line prefixed with its time and unit): three or more `cell.failed` lines mean the cell enrolled and then
  exits at start on every restart (dev 2026-12-04: a cell base passed the browser image by local id, which the cell refuses), so restarting
  or replacing it changes nothing. The host then fails at once with `cell_crashloop` and no replacement; `fleet.host.crashloop` (warn) logs
  the count and the last `err`, redacted and cut to 480 characters, and the pool's breaker counts it, so a base that breaks every cell
  stops being used instead of costing each Run two hosts and twenty minutes. A host still not registered at `registrationTimeoutSeconds` is not the end of its slot: its row is
  marked `failed` (`registration_timeout`), it is torn down as any failed host (journal captured, cell retired, machine destroyed), and one
  replacement is made for the same bound key with its own host row `<hostId>-r1`, a new token and a fresh deadline (steps carry the suffix `@r1`);
  `fleet.host.replaced` (warn) names both provider ids. The replacement is repaired the same way; if it does not register either, the demand
  fails `registration_timeout` as before. At most one replacement per slot; a warm host is repaired but never replaced. The demand row keeps the
  first host id; the Run and suite shards find the cell by bound key, so a replacement is invisible to them except for the longer wait. On agent37 `systemctl` and `journalctl` are `hostinit`'s (`apps/runtime-cell/internal/hostinit`: the VM has no systemd), which keeps a unit whose dependency failed under its own `Restart=`, so the repair is a backstop there.
- **Cell logs of a host that had trouble (built).** The cell logs to the `kodus-cell` journal on the host, and a destroyed host
  takes it along. In the teardown, before the retire and the destroy, the workflow reads `runtime_claims`, `runtime_claim_blockers`,
  `runtime_pr_images` and `runtime_runs` (DBOS step `hostlogs.read`). When a claim on the host's cell ended `blocked` or `failed`, a
  `workload_state` blocker row exists, a PR image whose builder claim ran there ended `failed`, a Run one of its claims served
  has an `inconclusive` probe in its report (`run_probe_inconclusive`: where a round the cell answered with no probe result lands,
  `transport_lost` or a browser round it could not play, while every claim is released cleanly; dev 2026-12-07 lost such a
  host's journal), or the host itself failed (`host_lost`, `registration_timeout`, ...), step `hostlogs.capture` runs `systemctl --failed` then `journalctl -u kodus-cell -u kodus-cell-enroll -u kodus-cell-injector -u kodus-cell-egress -u docker -u kodus-cell-start-retry -u kodus-cell-reaper -o short-iso -n 2000` (the failed units, the cell, every unit it requires, the boot retry of the cell and its reaper, with timestamps) and `dmesg -T | tail -200` on
  the machine through the provider's `exec` (agent37 `POST /v1/instances/{id}/exec`, which does not go through the cell, so it works while the cell is down; `journalctl` is `hostinit`'s) and writes them to
  the fleet's stdout: `fleet.host_logs.begin` (host, provider id, org, bound key, the newest 20 claim ids, reasons, line count, `unread`
  naming a section that could not be read), then one `fleet.host_log` per host line (`section`, `n`, `part` for a line longer than 480
  characters, `line`), then `fleet.host_logs.end`. Nothing is stored: the lines live where the fleet's other logs live. A clean host
  costs the read and nothing else. Best effort: the whole capture is bounded to 30 s, each section to its last 256 KiB, secret shapes
  are redacted the way logs and evidence are (`scrubLogs`), the journal is read by line count and never with `--since` (agent37's
  `journalctl` answers `--since` with "not implemented here"), a failure is only logged (`fleet.host_logs.failed`) and never keeps a host
  alive, and the step is recorded once, so a resumed teardown does not read the machine again. A provider with no `exec` writes nothing.
  `scripts/runtime/run-trace.sh` prints them for a Run's hosts.
- **Dead-man switch.** agent37 never deletes a running VM, so the dead-man is its auto-sleep: the class's `ttlSeconds` (2 h by
  default) is the idle timeout, and the workflow's `extend` sets it and touches the host's URL (only a request through the URL
  resets the idle clock; outbound traffic does not). A controller gone longer than the TTL lets the host sleep, and a host
  asleep for `deleteAfterSleepSeconds` (auto_delete, 1 h by default) is deleted by agent37 with no fleet alive. A sleeping host
  is `failed` (`dead_man`, or `past_due` when the wallet is) and the fleet destroys it; only an explicit stop makes a
  resumable `stopped` host.
- **Breaker.** After `health.maxConsecutiveFailures` failed hosts in a row the pool's status says `scalable: false`;
  placement drops it and the next pool takes new Runs.
- **Orphans.** The reconcile loop lists the provider by the installation label and destroys a host no row names after
  10 minutes; a row whose host is gone becomes `terminated`.

### 7.0.1 Warm hosts for a `perRun` pool (built, off by default)

A Run on an agent37 `perRun` pool waits for its own host to boot from the template and register. `perRun.warm`
removes that wait for an environment whose Runs came lately: the fleet keeps `perEnvironment` hosts made ahead from the
environment's **ready template**, registered and bound to no Run, and a Run binds one at once.

```yaml
perRun:
  registrationTimeoutSeconds: 600
  maxRunMinutes: 120
  warm: { perEnvironment: 1, idleMinutes: 30, maxHosts: 4 }   # absent: off
```

- **Key and arbiter.** A warm host is made for one organization and environment, with the bound key
  `warm:<org>/<environment>/<id>`. No Run's, setup's or suite's key equals it, so placement offers the cell to nobody.
  A Run takes it in three ordered steps by the reconcile pass: the host row's compare-and-set from the warm key to the
  Run's key (only while `ready`; the same row is what idle expiry compares against, so a host is a Run's or ended,
  never both), the hub's `POST /internal/fleet/hosts/{hostId}/bind` (cell and session, only while connected, not cordoned
  and still bound to exactly the warm key, same organization, a plain `run:<org>/<run>` key), then the demand's host.
  A hub that refuses puts the row back and the Run gets a host made for it as before.
- **What a warm host never does.** It never serves a second Run: after the bind it is an ordinary `perRun` host (serve
  while the Run asks or holds a claim, then retire and destroy). It never serves another organization or environment: the
  key names both and the hub checks the organization again. It never carries a Run's state: nothing ran on it before the
  bind, and it is destroyed, never returned, after the Run.
- **Who gets one.** Only organizations and environments whose Runs or first-pass suite shards asked this pool within `idleMinutes`
  (`runtime_pool_demand.since`), and only from a template that is ready: the fleet reads the template store without the
  resolver that starts a build, so a warm host never triggers one (the first Run still triggers it and waits as in section
  8.2). A side of a pair split across hosts (`run:<org>/<run>/base` or `/pr`: a pair too big for one host, or a pool with
  `perRun.ownHostPerSide`) is served like a Run's own key, one warm host per side, so `perEnvironment: 2` starts both
  sides warm. An ordinary first-pass suite shard (indices 0–15) can bind an unused host of its environment. The hub verifies its open demand in that pool and environment before rebinding. A cold base (`/cold`), spec listing (61), fresh-host retry (62) and main confirmation (63) keep dedicated hosts.
- **Top-up and cost.** On a reconcile pass that made no host for a Run, the pool is topped up to `perEnvironment` per
  environment and `maxHosts` for the pool. The pool's breaker and quota gates apply first (a pool that is not scalable gets
  none), a warm host's failure counts in the breaker, and the top-up leaves the provider's start budget for Runs
  (`WARM_START_RESERVE`: at least 4 starts left in the minute, 15 in the hour, 50 in the day, when the provider reports a start budget; agent37 reports none). A warm host that waits costs
  the host price for its wait, at most `idleMinutes` (about $0.05 for 30 minutes at $0.10 a host-hour, and it holds its memory against the account's awake limit), and it
  is reported as fleet overhead (section 11).
- **Idle expiry.** The host's workflow checks every 15 s and takes the host back (retire, destroy) when `idleMinutes` pass,
  when the environment's template is no longer the one the host was made from (a rebuild), when the template is gone, or
  when the pool no longer has `warm`. None of these is a failure.
- **Given back for waiting demand.** A reconcile pass that leaves demand waiting for room (a Run, a setup or a shard of
  another environment, since a ready warm host of the same one was bound first) moves up to that many ready warm hosts to
  `terminating` (`reclaimWarm`, log `fleet.warm.reclaimed`), with the same compare-and-set as the idle expiry; the host's
  workflow sees the row on its next read and tears it down. A warm host still booting is left alone. No step is added.
- **Steps.** Warm hosts run in the same `fleet.perRun:<hostId>` workflow with new step names only (`clock.warm`, `warm:<i>`,
  `warm.expire:<i>`, `warm.extend:<i>`); the steps of a Run host are unchanged, so a deploy needs no `RUNTIME_RELEASE_VERSION`
  bump for them. Change the version only if a release changes an existing step.

### 7.0.2 Stopped spare hosts for a `perRun` pool (built, off by default)

Measured on agent37, 2026-12-08 (4x32 VMs from an environment template, 100 GB disk): six creates at once took 322 to 479 s,
while a stopped VM came back to `running` in 1.4 s at p50 and 4.1 s at p90 (48 samples, bursts of six included), and its
Docker answered at 4.4 s p50. A stopped VM bills only its disk ($0.09/GB-month: about $9 a month for 100 GB) against about
$64 a month running. 3 resumes in about 66 took minutes (agent37 moves a stopped disk to another machine when its own has no
room), so a resume is bounded and a create follows it.

```yaml
perRun:
  spares: { perEnvironment: 6, maxHosts: 12, idleHours: 24 }   # absent: off
```

- **What a spare is.** A host created from the environment's ready template and stopped once the provider says `running`,
  before it ever enrolls: it is created with no bootstrap, so its disk is the template's disk, with no identity and no Run's
  code. One row per spare (`runtime_spare_hosts`, keyed by its provider tag): organization, environment, pool, the template it
  was made from and a hash of the pool's host class (size and network allow list are fixed at create: a spare of an older class is
  never taken and the sweep ends it), `creating`, `stopped` or `in_use` (taken, until the host row names its provider id).
- **Refill.** The reconcile pass, on a pass that left no Run waiting (as warm hosts), makes spares up to `perEnvironment` for
  each environment whose Runs asked the pool within `idleHours`, from its ready template only, at most `maxHosts` in the pool.
- **Use.** A Run's or a first-pass suite shard's host (`run:`, `suite:`), about to be created from its environment's template,
  first takes one `stopped` spare of the same organization, environment, pool and template (a row deleted once: one host takes
  it). It resumes it with the host's own fresh bootstrap (a token bound to that host id and key, as a create's). A resume that does not reach
  `running` within 60 s, or fails, destroys the spare and the host is created as before. A resumed spare is then that host: it
  registers, serves and is destroyed by its teardown. Nothing is kept after a Run.
- **Ends.** A sweep on the orphan pass destroys a spare whose template is no longer the environment's ready one, whose
  environment asked nothing within `idleHours`, of a pool that turned spares off, or stuck `creating` for 30 min; and drops
  the row of one the provider no longer has. The orphan pass spares the tags of spare rows and the provider ids of live host rows (a
  resumed spare keeps its first tag).
- **Isolation.** Unchanged: a spare holds only the template's disk, a host is still enrolled once under its own id, and a host
  that ran a Run is never kept.

### 7.1 The `pooled` loop (documented, not built)

Every 15 seconds, and at once on a Postgres `NOTIFY runtime_pool_demand`, under the cluster lock, per pool:

```
committedMb   = Σ live claims' memory on the pool's cells (heartbeat memory)        // ADR-070 units
pendingMb     = Σ runtime_pool_demand not expired for the pool
hostMb        = the class's allocatable memory per host (describe(), then the cells' own figure once seen)
needed        = ceil((committedMb + pendingMb) / hostMb)
desiredReady  = clamp(min, max, needed + warm)
launching     = hosts in requested | provisioning | bootstrapping
```

Then, in RunsOn's order (it frees quota before spending it):

1. Destroy hosts in `failed` and orphans past their grace (7.4).
2. Replace unhealthy hosts (7.3), unless the pool is above `maxUnhealthy`.
3. Replace drifted hosts (spec hash), within the budget, create first and drain after.
4. Create `desiredReady - ready - launching` hosts, within the rate budget and `max`, each as one DBOS workflow.
5. Drain hosts above `desiredReady` that were empty for `consolidateAfter`, emptiest and oldest first (Nomad's
   `least_busy`), within the budget. A host with a live claim is never a scale-down victim.
6. Drain hosts past `expireAfter`, one at a time.
7. Write the pool's status (counts, `scalable`, `nextHostReadyAt` = the median time to ready of the pool's last ten
   hosts after the oldest launching host's start).

`stopped` hosts (RunsOn's stopped pool, an EBS-warmed AWS instance) are an option for classes whose provider has
`stop`/`resume`. agent37's stop keeps the disk and releases compute (a stopped VM bills only its disk), so an agent37 pool could use
them; the only stopped hosts the agent37 profile keeps today are template build hosts (§8.2.3).

### 7.2 One host's life in a `pooled` pool

```mermaid
stateDiagram-v2
    [*] --> requested: loop decides
    requested --> provisioning: provider.create (clientToken = host id)
    provisioning --> bootstrapping: provider says running
    bootstrapping --> ready: hub registered its cell, first hello
    bootstrapping --> failed: registrationTimeout
    ready --> draining: scale-in, drift, expiry, unhealthy, admin
    draining --> terminating: no live claim on its cell, or drainTimeout
    terminating --> terminated: provider.destroy, then list shows it gone
    provisioning --> failed: provider error after retries
    failed --> terminating
    terminated --> [*]
```

Each arrow that touches the outside is a step of a DBOS workflow keyed by the host id
(`fleet.create:<hostId>`, `fleet.drain:<hostId>`), so a controller restart resumes it:

- **Create.** Insert the `runtime_hosts` row (`requested`) before any call, so nothing exists at the provider that no
  row names. Mint the fleet token (7.5). `create` with `clientToken = hostId` and the token in the bootstrap payload.
  Poll `get` with a bounded backoff until `running`. Wait for the hub's `runtime_cells.host_id = hostId` row and a
  session, with a DBOS durable sleep, up to `registrationTimeout`; else `failed`.
- **Drain.** `POST /internal/cells/:id/cordon` at the hub (sets `cordoned_at`; the directory and the hub's admission
  skip the cell). Wait until no live claim is on the cell. The wait is bounded by construction: a claim's hard expiry
  is absolute (`runtime_claims.hard_expires_at`), so `drainTimeout: claimHardExpiry` is the latest hard expiry on the
  cell. Then revoke the cell row (the hub drops it at the next handshake) and destroy.
- **Destroy.** `provider.destroy`, then confirm with `get`/`list` that it is gone; `terminated` only then.

A Kodus admin may cordon or drain a host or a pool from the screen; a customer may cordon their own static cells
(Settings → Cells), which the hub applies the same way. Cordon is a hub feature, so it works with no controller.

### 7.3 Health and replacement

A ready host is unhealthy when its cell has no heartbeat for `heartbeatLossTimeout`, when the provider reports it
failed, or when its cell reports an unsafe host it should not (`hostHardening`, `isolation-architecture.md` "Host
checks"). The controller drains it (claims on a dead cell already fail through the hub's silence rule,
`apps/runtime/src/hub/cell-hub.ts:46` `CELL_SILENCE_MS`) and creates its replacement first. Above `maxUnhealthy`
of a pool, it stops replacing and raises an alarm: a bad image or a provider outage is not fixed by more hosts
(MachineHealthCheck short-circuit, Karpenter's 20%).

### 7.4 Orphans, leaks and cost safety

- **Orphan pass**, every 5 minutes: `provider.list(installation tag)` against `runtime_hosts`. A provider host no
  row names, older than 10 minutes (a create in flight has its row first), is destroyed and logged
  `fleet.orphan.destroyed`. A row whose provider host is gone becomes `terminated`. A cell connected with no host
  row (a hand-registered host in a fleet pool) is cordoned and alarmed, never destroyed.
- **Ceilings.** Each pool's `max`; an installation-wide `maxHosts` and `maxUsdPerHour` (sum of `usd_per_hour` of
  non-terminated hosts) that refuse creates above them; agent37's memory-awake limit and wallet are a third ceiling the
  provider enforces.
- **Dead-man switch on every host** (Buildkite's self-termination, turned into a lease):
  - agent37: auto-sleep with `idle_timeout_seconds` = the class's `ttlSeconds` on create, extended by the controller (`PATCH`
    and a touch of the host's URL) on each loop; a controller gone for longer than the TTL lets the host sleep, and
    `auto_delete_seconds` removes it after `deleteAfterSleepSeconds`.
  - AWS: `InstanceInitiatedShutdownBehavior=terminate`, and a host systemd timer that powers off when its cell has had
    no accepted hello for 6 hours (`hub-protocol.state`, already written after each hello). It keeps serving through a
    controller outage, since the hub, not the controller, is what it checks.
  - bare metal and static: no self-destruction; cordon only.
- **Spend alarm**: pool spend per hour and fleet overhead (host-hours no claim held) per day, with an alarm on each.

### 7.5 Idempotency

| Operation | Key |
| --- | --- |
| Provider create | `clientToken = hostId` (EC2 `ClientToken`; agent37: the host's instance is found by its tag before a create) |
| Host workflow | DBOS workflow id `fleet.create:<hostId>`; steps with stable ids |
| Fleet token | One per host id; minting again for the same host returns `already_issued` unless the old one expired unused |
| Cell registration | The token is burned in the same transaction that inserts the cell row (today's `redeemAndRegister`) |
| Destroy | Idempotent at the provider; the row moves to `terminated` only after the provider says gone |

### 7.6 When something is down

| Down | Effect | Recovery |
| --- | --- | --- |
| runtime-fleet | No new hosts, no scale-in. Ready hosts keep serving; placement keeps working on them; waiting Runs wait to their 45 min limit or move to another pool whose hosts are up. agent37 hosts sleep after `ttlSeconds` (2 h by default) without extension, and are deleted `deleteAfterSleepSeconds` later | A new replica takes the lock; DBOS resumes every host workflow; the orphan pass reconciles |
| A provider's API | Breaker opens for its pools; new Runs fail over by the policy; running hosts unaffected | Half-open probe |
| A provider's machines (agent37 outage) | Cells go silent; claims fail through the hub's silence rule; new Runs go to the next pool; in-flight Runs end `backend_unavailable` ("run it again") | Unhealthy-host replacement, short-circuited above 20% |
| The hub | Cells reconnect with backoff (today); controller sees no registrations and holds creates (breaker by registration timeout) | Hub back first, then cells |
| Runtime Postgres | Everything stops deciding; hosts keep running | No action; the dead-man switch bounds agent37's cost |

## 8. Host bootstrap and identity

### 8.1 One enrollment everywhere

```mermaid
sequenceDiagram
    participant F as runtime-fleet
    participant H as hub (internal, fleet CN)
    participant P as provider
    participant C as new host: cell
    F->>H: POST /internal/fleet/registration-tokens {hostId, poolId}
    H-->>F: kcf_… (single use, TTL = registrationTimeout, bound to pool, host, owner kodus)
    F->>P: create(class, bootstrap: hub URL, hub CA, token)
    P->>C: boot from the host image; token by the provider's channel (instance env, user data, cloud-init)
    C->>C: cell register: key made on the host, CSR
    C->>H: POST /cells/register {token, csr}
    H->>H: burn token, insert runtime_cells {pool, host, owner kodus}, sign 24 h cert
    H-->>C: certificate, issuer
    C->>C: delete the token file; cell starts, dials /cells (mTLS)
    C->>H: hello (pool and host are not in it: the hub knows them)
```

- **The fleet token** is a new kind next to `kcr_` (`libs/runtime/contracts/cell-token.ts`): `kcf_` + 32 random
  bytes, stored hashed in `runtime_cell_tokens` with new columns `pool_id`, `host_id`, `owner`. It is single use, its
  TTL is the pool's `registrationTimeout`, and it binds every attribute, as GitLab 16, Teleport and Kubernetes do
  ([self-hosted.md](self-hosted.md) Decision 1). Only runtime-fleet may mint one: a new internal route accepts only the
  fleet's client CN (the internal guard today admits any CN in `RUNTIME_WORKER_ALLOWED_CNS`,
  `apps/runtime/src/shared/identity/internal-auth.guard.ts:31`; routes get a per-route CN list). An org owner's
  token can never make a `kodus` cell; a fleet token can never make one of an org.
- **It replaces `RUNTIME_MANAGED_CELLS`** (`config.ts:279`) for fleet hosts. A static map of pinned serials cannot
  follow hosts that come and go; it stays for the dev cell until that cell joins a static pool.
- **Delivery, per provider.** The token is the only secret a host receives, and it is dead once used:

| Provider | Channel | Note |
| --- | --- | --- |
| agent37 | the instance `env` on create: `KODUS_ENROLL`, base64 JSON of `hubUrl`, `hubCa` and `token` | agent37 stores env write-only and never returns it; it is never in `metadata` or the name. The base's entrypoint writes `/tmp/kodus-enroll.json` only while the host has no identity and unsets the variable before dockerd and hostinit start; the cell's boot unit runs `cell register -bootstrap /tmp/kodus-enroll.json`, which deletes the file once the hub answered. agent37's exec still inherits the instance env, which is why only a single-use token goes there |
| AWS | user data (IMDSv2 only, hop limit 1) | Readable by root on the host until burned; never by a machine (S-01). Later option: the instance identity document as an attestation in place of the token (open decision 9) |
| bare metal | cloud-init NoCloud seed on the PXE boot, or the provider API's user data | The same file |
| static | a person pastes it (Settings → Cells → Connect a cell, `connect-cell.tsx`) | Today's `kcr_`, unchanged |

- **No long-lived secret on a host.** The key is made on the host and never leaves it; the certificate lives 24 h and
  renews over mTLS; the hub CA arrives in the bootstrap payload or the host image. A cell that serves org secrets holds no OpenBao identity: the hub mints, per claim, a short-lived token whose policy reads that claim's org alone, so root on a Kodus host reads, while a claim lives, only the secrets of the orgs whose claims run there (`sandbox.md` "Secrets: OpenBao"). A dedicated cell may still hold a static AppRole narrowed to its own org. OpenBao has no public address: a Kodus host reaches it through the hub's vault relay over its mTLS identity (`-openbao-via-hub`, `RUNTIME_OPENBAO_VIA_HUB`), admitted only while it holds a live claim with secrets. Provider credentials (agent37 API key,
  AWS role) exist only in runtime-fleet: the host's own AWS role holds ECR pull and its logs, nothing that creates or
  lists hosts.
- **The host image never holds an identity.** The template pipeline builds it from a host that never registers
  (section 8.2), and a host starts its cell only after `cell register` succeeded.

### 8.2 Host images and environment templates

A Run asked while its environment's template is `building` does not boot a host from the cell base (two cold cells ended `environment_not_prepared`): the Run's perRun host waits for the build (`apps/runtime/src/fleet/per-run-host.ts` `waitForTemplate`), the Run's acquire keeps answering `no_capacity` with the text "waiting for the environment to be prepared", and the host starts from the template once it is `ready`. A build that ends `failed` with the environment's own failure (`bake_failed`: its recipe or setup did not bake) fails the demand `template_failed`, which does not count against the pool's breaker (one organization's setup never stops hosts for the others). A failed image bake (the setup was ready and its bake accepted, then the cell refused `cell.seal` with `bake_failed_<reason>`: stored `image_bake_failed:<reason>[: <detail>]`, or `bake_failed:error`/`timeout`/`cleanup_pending` on rows written before that word, `template-store.ts` `isPlatformBakeFailure`) is Kodus's failure, never the environment's: a Run whose pair shares one host boots it cold, a Run split per side (`/base`, `/pr`) cannot pass cold and fails `template_unavailable` (Kodus's words: nothing to change, tried again automatically; not counted by the breaker; log `fleet.host.template_unavailable` with `alarm: true`). The build logs `template.bake_failed` with `alarm: true`; it counts toward `TEMPLATE_STOP_AFTER_FAILURES` (each try pays a host), and once stopped it is tried again by itself `PLATFORM_BAKE_RETRY_HOURS` (6) after its last failure, where a stopped setup failure waits for a new cell base, fingerprint or retry. Any other failure (provider, save, watchdog) keeps the cold boot. The check after the wait reads the template without triggering a build (`TemplateResolver.peek`). A Run that finds no template and no build starts the build itself (`TriggeringTemplateResolver.resolve` awaits `TemplateBuildTrigger.onDemand`, bounded by `BEGIN_WAIT_MS`, until `buildEnvironmentTemplate` has written the `building` row and called `begun`; it never waits for the build), so the host step's `template.build` check right after sees `building` and the first Run of an environment waits too. A suite shard's host never waits, and a Run whose build is refused or held (no bake, failure back-off, org not admitted) keeps the cold boot.

On agent37, the host image and the environment's warm state are one artifact: an **agent37 template per environment** (a snapshot of a VM, `POST /v1/instances/{id}/snapshot`, `saving` then `ready`).

| Artifact | What it is | Built by |
| --- | --- | --- |
| Host recipe | `cell-host.sh install` (kodus-installer): the cell release, units, sysctls, state disk, nftables base | Release pipeline; the same script on every provider |
| agent37 cell base | The recipe on an agent37 VM (`scripts/runtime/dev-agent37/build-cell-base.sh`, `base-setup.sh`, and `entrypoint.sh` on the VM), `cell preflight` passing, saved as `kodus-cell-<...>`. agent37 VMs have no systemd, so the units run under `hostinit`. Docker's data root and the cell work dir are on the data disk; the work dir is an XFS (reflink) file system in a sparse file `/root/kodus-cell.xfs`, mounted at `/root/kodus-cell` at every boot. The snapshot keeps the whole data disk. Never enrolled | Template step, once per release |
| **agent37 environment template** | A setup host created `from` the cell base, enrolled with a `kcf_` token bound to `template:<org>/<env>` (or the per-run host the environment's own default-branch setup ran on, section 8.2.4), that ran the environment's setup on the **default branch only** (S-52: never PR code): the baked images and the seeded data. Then sealed, once its bake has recorded its images (the cell refuses `cell.seal` while it bakes, and with `bake_failed_<reason>` when a bake it accepted ended with no image; the seal's ack says how many baked images the disk keeps, and a template with none of the images its bake named is refused as `template_empty`, never promoted), with the cell stopped, identity, token file and `/tmp` removed, and saved as `kodus-env-<org-hash>-<env-hash>-<fingerprint>-<base-hash>` | Template step (`apps/runtime/src/fleet/template/`), per environment, template key (§8.2.2) and cell base |
| AWS AMI, bare-metal image | The recipe by Packer, Image Builder or PXE | Later, with the `pooled` loop |
| Shared bake registry ([shared-baked-environments.md](shared-baked-environments.md)) | An environment's OCI images by digest | Stays for static and `pooled` pools; agent37 pools use no registry for now (a pool has no `imageStore`, each host builds its own images; the image-store code works with any registry endpoint) |

Rules:

- **Only a setup host is saved.** The template step saves the disk of the setup host after its seal (`images.save`). Run
  hosts are never snapshotted and are deleted after the Run.
- **Replacement.** A new template is recorded in `runtime_env_templates` (org, environment, fingerprint, snapshot name,
  state). Once it is `ready`, the older one of that environment is marked replaced and its template deleted (`DELETE /v1/templates/{name}`). A
  name is at most 63 characters (`^[a-z0-9][a-z0-9-]{0,62}$`), so org and environment go in as short hashes.
- **A save the provider cancelled is asked once more.** A save the provider reports as `cancelled` (the machine kept)
  is removed and asked again once (`template.save_retry`); a second failure, or any other, fails the build `save_failed:<status>`
  (`timeout` when it is still saving after the polls); a save failure backs the environment off 2 minutes
  (`SAVE_FAILED_BACKOFF_MINUTES`), not the 30 a broken bake waits, since the bake was fine. The cancel was seen on the
  previous provider (boat, 2026-12-03); an agent37 snapshot reports `saving`, then `ready` or `failed`.
- **A build starts from the environment's previous template.** When the environment has a ready template on the same
  pool and the same cell base as the pool's now, the setup host is created `from` that template, not from the
  cell base. Its disk already holds the images, the build cache (`cache/env/<key>`), the build state and the registry
  seed of the last setup, so the build is incremental instead of cold (a compose build of four services, two of them
  large, took 22 minutes cold). The template cell adopts the previous catalog as a Run host does (section 8.2.1; the
  bound key `template:<org>/<env>` is accepted), so those keys are found. Only images, build cache and build state carry
  over. The new setup is a clean setup claim: it never restores the previous bake's volumes (`restoreData` returns for a
  setup), so every service's data is seeded from scratch, and once its own bake is acknowledged the previous generation
  and its seeded volumes are removed before the disk is saved. If there is no ready template, it is of another cell base,
  its template is gone, or creating a host from it fails, the build falls back to the cell base and is cold, as before.
  `template.built` says which one was used (`source: template|base`). The previous snapshot is deleted last: after the new
  one is ready, promoted, and the setup host created from it is destroyed. A failed build keeps it. A build that started
  from the template and failed marks its stored failure (`@template` at the end); the next attempt for that environment,
  pool and base starts from the cell base, so a template that cannot build never blocks rebuilds. A later success clears
  it, and a failure of a build from the base never blocks the template as a source.
- **A new cell base rebuilds the template.** A template's disk holds the cell of the base its setup host booted, so the
  row records that base (`cell_base`, migration 61). Once the pool names another base (a cell release, a security fix),
  the old template is no ready template: Run hosts boot the new base (cold) and the rebuild pass builds the template
  again on it, under a name of its own; promoted, the old snapshot is deleted. Without this, a new cell reached Run
  hosts only when the repository's setup changed.
- **Customer data at rest in agent37.** A template holds the environment's seeded data and images (a snapshot of the
  VM's whole data disk). The class's `region` (`us` or `eu`) is a field of the host; where agent37 keeps a template's bytes beyond
  it is not stated here. Which orgs get a template is decided by their setup in the product (release track and plan);
  a pool that names orgs in `admission.allowOrgs` makes the template step refuse any other org.
- **CPU.** The agent37 profile runs the cell on `docker-gvisor` and takes no microVM memory snapshot: the template holds
  the disk only, so the host's CPU model does not matter to a restore. (On the previous provider, boat, a Firecracker memory
  snapshot restored only on the CPU it was taken on and no model was promised; measured 2026-12-02, section 13.1.) The cell
  grants a claim more CPUs than the host has only when `-gvisor-cpus-max` is set above them: the workload runs on the host's
  CPUs (dockergvisor `grantedCPUs`, log `claim.cpus_granted`); memory is never stretched.
- **The account.** agent37 bills per minute while a VM is awake and charges nothing per start; a stopped or sleeping VM bills
  only its disk ($0.09 per GB per month). The limit is the memory awake at once (section 6.3), so the setup host of a template
  build waits for room in the account before it makes its VM (`SetupHost.waitForRoom`: `provider.quotas().canStart`, 60 x 30 s
  by default; past it the build ends `quota_exceeded`).
- **runsc after a restore.** On the previous provider (boat), a docker-gvisor host restored from a snapshot did not list `runsc`
  in `docker info` until Docker restarted. The cell never restarts a Docker it shares with the host's owner: it refuses to start
  with `ErrNoRuntime` (`internal/isolation/gvisor/gvisor.go`) and `cell preflight` names the fix. The bootstrap that owns the
  daemon does the restart: `apps/runtime-cell/scripts/dev-gvisor-cell.sh` restarts Docker once when `runsc` is missing, waits
  up to 30 s, and exits with a clear message if it is still missing. On agent37 the base's entrypoint
  (`scripts/runtime/dev-agent37/entrypoint.sh`) owns dockerd at every boot.
- A template keeps its bakes' images as `docker save` tarballs next to the bake catalog; the cell refuses the seal as busy while it writes them, and a host made from the template loads them in the background after the cell connects (`apps/runtime-cell/internal/drivers/dockergvisor/bake_keep.go`; knobs.md row 2). The tarballs were added because boat's saved snapshot kept the cell's state directory, not Docker's image store; an agent37 snapshot keeps the whole data disk with Docker's data root, and whether the tarballs are still needed there is not measured. Unit-tested, not proven on a Run.
- A template never holds an identity: the seal step removes the key, the certificate and the token file before the
  save, and a host made from it registers with its own token.

#### 8.2.2 The template's key, staleness and freshness

A template used to be keyed by the digest of every repository's commit and the recipe, so any main push built it again
from scratch (1 h 17 min on a large monorepo). Gitpod restores the main prebuild and checks the PR out on top, keeping the
stale files, and falls back to a plain clone when the restore fails
(`components/content-service/pkg/initializer/prebuild.go`); Codespaces splits a heavy `onCreate` from a cheap
`updateContent`. The template now does the first half and the Run host the second.

- **The key** (`bakeFingerprintOf`, `libs/runtime/run/build-inputs.ts` `templateKeyOf`) of an environment of one repository
  is the digest of the recipe (it covers the compose files and Dockerfiles the recipe carries) and the digest of the
  **build inputs** at the default-branch commit: lockfiles, package manifests (a `package.json` without its `version`),
  Dockerfiles, and the compose files the recipe names. The cell base is the other half of a template's identity and was
  already in its row and its name. The product reads the inputs (it holds the repository credentials;
  `build-inputs.reader.ts`) and sends one digest on the setup command (`buildInputsDigest`), which the setup record keeps.
  It groups up to 50 paths per read, with a 48 MiB budget for file contents. Unknown sizes reserve the full 8 MiB
  per file. When GitHub's Contents API returns `encoding: none`, the reader fetches the blob by SHA and checks
  its decoded size. An omitted lockfile body must never hash as an empty file.
  A main push that changes only app source gives the same key, so the template stays and the commit's setup runs as before.
- **Falls back to the commit.** When the product cannot tell (no listing on the platform, a Git failure, a listed file it
  cannot read, no input files, more than 300), or for a multi-repository environment (its bake is keyed by every
  repository's commit, `setupRefsDigest`), the key is the old one. A wrong answer can only cost a rebuild; "cannot read"
  is never "unchanged".
- **A stale template still serves.** `readyName` never looked at the commit: a ready template on the pool's cell base
  serves whatever main is now. The Run host's build (the PR side, and the main side of a suite) runs on the template's
  disk: the build state and exported cache under the template cell's id (§8.2.1; build-cache.md section 1), so unchanged
  layers hit and only what main changed is built. The template's baked image is for its own commit and is not used for
  another one.
- **Freshness bound.** The rebuild pass (`TemplateRebuildPass`) rebuilds a ready template of an unchanged key when it is
  `RUNTIME_FLEET_TEMPLATE_MAX_AGE_DAYS` old (default 14) or `RUNTIME_FLEET_TEMPLATE_MAX_MAIN_COMMITS` main commits behind
  (default 100); 0 turns a bound off. The commits are the distinct main commits the pass has seen in a default-branch
  setup since the template's own (`noteMain`; pushes coalesced into one setup count once, so it undercounts). The
  rebuild is a row of its own (its fingerprint is a hash of the key and a nonce; `input_key` holds the key), so the older
  template keeps serving until the new one is promoted and then is replaced like any other; it starts from the older
  template, as every build does (§8.2), so it is incremental. A failed rebuild backs off 30 minutes like any build.
- **Baselines.** A template kept across a main commit still gets the baseline suite run of that commit
  (`TemplateBuildTrigger.onMainKept`), while a ready template exists on a pool.
- **On the environment page.** The environment view carries `template: { mainSha, builtAt, commitsBehind }` and the setup
  card says which main commit the template holds, its age and how many main commits came after.
- **Rolling out.** A template built before this has no `input_key` (its fingerprint is its key) and a key made from the
  commit; the first setup after the release gives another key, so each environment rebuilds once.

Decided items this touches (read; none of them is reopened, two are narrowed):

| Item | Where | How it stands |
| --- | --- | --- |
| "The template is main, built. No build is needed" (sharded hosts of a baseline or PR suite start from it) | e2e-suites.md section 2.1 step 3, decided 2 | **Narrowed.** The template is main at its own commit; a host's build brings the newer commit in over the template's cache (a warm build, not a bake boot). "Main baseline once per main commit" (decided 1) is kept by `onMainKept`. |
| A template is built when a setup records a new bake fingerprint of every repository's commit and the recipe | e2e-suites.md section 2.1 step 1 | **Narrowed**, to the key above; a multi-repository environment keeps it. |
| Apply the changed files over main's baked image is rejected (a compiled frontend would serve main's old output) | monorepo-speed-and-targeting.md Decided 2, reopened gated in incremental-pr-side.md | **Not touched.** Nothing is applied over an image: the side runs its own build, over the template's cache. incremental-pr-side.md (not built yet) lists "the base side when main moved past the bake" as out of scope; this section makes that case routine and answers it with the ordinary build. A measurement of that build on a template many commits behind is still to take. |
| A preview's state is never carried to another sha (persistent-state D3) | persistent-state.md | **Not touched.** That is preview state; a template holds the default branch's build state and seed data, which were always carried to the next build (§8.2 "A build starts from the environment's previous template"). |
| A template holds the default branch only (S-52) and the build must report the requested fingerprint | §8.2, template AGENTS.md | **Kept.** The bake is still the default branch's head at build time, and must report the key. |

#### 8.2.3 Kept build hosts (built, off by default)

A template build starts from the environment's previous template or the cell base (§8.2), and its Docker build step (about 15
of 20 minutes when the layers are cold) is the cost. agent37's **stop** keeps the VM's disk and releases compute (a stopped
VM bills only its disk), so a pool may keep an environment's build host stopped between builds, with Docker's images, runsc
registration and BuildKit cache on it. Measured on the previous provider (boat, `large`, removed 2026-12-04): resume 1.2-1.6 s
to ready and a rebuild showed `CACHED` layers; the saving on agent37 is not measured:
```yaml
perRun:
  keepBuildHost: { maxHosts: 4, idleDays: 7 }   # absent: off, a setup host is destroyed after its build as before
```

- **Key.** One row per organization, environment and pool (`runtime_kept_build_hosts`, migration 69): the primary key is the
  key, so a host is never offered to another organization, environment or pool, and an environment never has two. It also
  records the cell base; a host of another base is not taken (its disk holds the old cell) and is ended by the sweep.
- **Keep.** Only a build that ended `ok` and promoted its template. After the seal, the save and the promotion, the cell is
  retired at the hub, the row is written `stopping` (refused when the pool already keeps `maxHosts` others or the environment
  has another host: then the host is destroyed), `provider.stop` is called (`POST /v1/instances/{id}/stop`, which answers at once
  with `stopping`) and the build **awaits `stopped`** (`get`, 30 x 3 s) before the row turns `stopped`. A stop that fails or
  does not settle destroys the host and drops the row. agent37 has no per-host snapshot switch: any VM keeps its disk on a
  stop. Run hosts are never kept.
- **Resume.** A build takes the row once (`stopped`, same cell base, kept less than `idleDays`): `in_use` is busy, so a build that
  finds the host busy or missing creates a host exactly as before. The hub enrolls a host id once (`already_registered`), so the
  resumed host is enrolled under the build's new `tpl-` id with a fresh `kcf_` token bound to `template:<org>/<env>`; the provider
  keeps its old `kodus.host` tag (`hostTag`), which the orphan pass spares through the row and the watchdog maps to the build's id. The
  agent37 adapter's `resume` stores the fresh bootstrap in the instance env (`PATCH /v1/instances/{id}`) and starts the VM
  (`POST /v1/instances/{id}/start`, which rebuilds the instance's environment); it takes only a host that is `stopped`. The
  base's entrypoint writes `/tmp/kodus-enroll.json` from it while the host has no identity, and the build waits for the
  cell to connect (18 x 10 s).
- **Why the resumed cell enrolls (checked against the boot units).** The host is kept only after the seal, so its disk is the
  same as a template snapshot's: no certificate, key, token file or `/tmp`, and the enroll unit (`ConditionPathExists=!
  .../identity/cert.pem`, `fleet-wait` for `/tmp/kodus-enroll.json` for up to 300 s, then `cell register -bootstrap`) runs at
  the resume's boot like at a create, with the bootstrap arriving in the instance env at the start as it does in the create body.
  Options considered: (a) re-admitting the old identity is refused, because the seal and `retire` revoke it on
  purpose (§8.1: one enrollment per host id, never reused) and the old cell's key would outlive a template; (b) a boot-time
  identity check in `cell-host.sh` is a base change in another repository and is not needed while the seal precedes the keep.
  `buildEnvironmentTemplate` keeps a host only if `seal` ran in that build. A host that still held an identity (an unsealed one) would
  start its old, revoked cell, never connect, and end `not_registered`: the safe cold fallback.
- **A resumed host may be cold.** Nothing depends on Docker's cache being there: if it is missing, the build simply builds cold.
- **Failure.** A resume that fails (not stopped, gone, no capacity, a cell that does not connect) destroys
  the host, drops the row and ends the build with `watchdog:kept_resume_failed:<why>`, which `holds` does not back off from: the
  next rebuild pass creates a host as today. A build on a kept host that fails destroys it and drops the row, and stores `@template`,
  so the next attempt starts from the cell base.
- **Expiry and cost.** A stopped VM bills only its disk. `KeptBuildHostSweep` (every 10 minutes)
  destroys a host unused for `idleDays` (default 7; the schema caps it at 13, a bound kept from the 14 days the previous provider (boat, removed 2026-12-04)
  kept a stopped host's data; agent37's own retention of a stopped VM's disk is not read here), one of a pool
  that stopped keeping hosts or moved to another cell base, and a row stuck `in_use` or `stopping` for 6 hours; it drops the row of
  a stopped host the provider no longer has. A destroy that fails keeps the row.
- **What it narrows, not reverses.** "A setup host serves one setup of one org" (the consequences under §12.1, "an agent37 host never holds two orgs' claims") holds: the build host is still enrolled once,
  as its own `tpl-` host with a token bound to `template:<org>/<env>`, and never serves any other key. What is reused is the
  provider's disk of that organization and environment, as a Run host reuses a template's disk. The new setup is still a clean
  setup claim (§8.2: it never restores the previous bake's volumes), and the previous snapshot is still deleted only after the new
  template is promoted.
- **Not proven live.** The base's entrypoint must write the bootstrap from the env of a start; if it does not, a resume ends
  `not_registered` and the build creates a host next time. See `scripts/runtime/dev-agent37/entrypoint.sh`.

#### 8.2.4 One boot: the setup's host becomes the template's host (built, on where templates are built)

Measured on dev, 2026-12-06: the environment's setup ran 14:28 to 14:35 on its own per-run host (bound key `setup:<org>/<hash>`);
the rebuild pass then started a template build at 14:36, whose second 32 GB VM booted the project again (to 14:52), baked (2.5 min)
and snapshotted its 100 GB disk (to 15:05). Two boots of one default-branch head, a second host paid for, and the longest part
of the template's time (shared-image-store.md section 1: 1 h 17 on a large monorepo).

**Today (before this section).** The setup runs on a `setup:` host that ends with the setup. The template build is a separate step
(`TemplateRebuildPass` finds the active setup, `TemplateBuildTrigger.start` boots a `template:<org>/<env>` host, asks for a second
setup on it through `RequestingSetupHost`, reads that setup's record from `runtime_template_setups`, seals, saves).

**Now.** On a pool whose fleet builds templates (`FLEET_HOST_SEALER` and `FLEET_TEMPLATE_SETUP_REQUESTER` provided, an image provider,
`perRun`), the host a default-branch setup ran on is the one that is sealed and saved. Nothing changes for the worker, the API
(`POST /runtime/environments/:id/setup`), the setup record or the screens: the setup is placed and run exactly as before; what
changes is what the fleet does with its host when the setup ends.

1. **The setup host is kept past its setup.** The per-run workflow of a `setup:` host (`per-run-host.ts` `serve`) used to end as soon
   as nothing asked for it (no demand, no claim). It now first offers the host to the template build (`SetupHostAdopter.adopt`, step
   `adopt:<n>`): `TemplateBuildTrigger.adoptSetupHost`, which answers `adopted`, `wait` or `no`.
   - `wait`: the setup's record is still `setting_up` (the claim is released a moment before the record is saved). The workflow asks
     again every `serveCheckMs`, for at most `ADOPT_WAIT_MS` (10 min) after the host went idle.
   - `no`: the host ends as before. The reason is logged (`template.adopt_skipped`: `setup_blocked`, `setup_superseded`,
     `not_default_branch`, `org_not_admitted`, `template_ready`, `held`, `environment_busy`, `no_setup`, `pool_gone`;
     `template.skipped` `no_bake_fingerprint`).
   - **No adoption, no loss of the template.** The setup's end defers the rebuild pass's build (`onSetupFinished`, `template.deferred_to_setup_host`)
     only while a host of the image provider is still up for the setup's key. When that host ends without being adopted (expired at
     `maxRunMinutes`, failed or lost, abandoned, `ADOPT_WAIT_MS` gone, or answer `no`), the workflow, after its teardown, tells the build
     (`SetupHostAdopter.ended`, step `adopt.ended`, `TemplateBuildTrigger.setupHostEnded`; log `template.setup_host_ended`), which starts
     the build the old way: a `template:<org>/<env>` host and a second setup, for the setup that host ran and only if it is still the
     environment's current default-branch setup. The same guards apply (held key, ready or building template, failure backoff), so it
     never doubles an adoption. A setup host of a pool of another provider is never waited for: its setup's end builds as before.
   - **Other pools.** The environment's build key is one per process, so after an adopted build ends the setup's other admitted image
     pools are started (`startAll`, the pool of the adopted host excepted); the rebuild pass covers what is still missing.
   - `adopted`: the build wrote its `building` row naming this host as its setup host. While that row is `building` the workflow
     keeps the host: past `maxRunMinutes` (a seal and a 100 GB save outlast it), with its dead-man TTL extended, and with its cell
     gone without failing it (the seal stops the cell on purpose). Once the row ends (ready, failed, or ended by the watchdog) the
     workflow's teardown retires the cell and destroys the host, as for any per-run host. The workflow, not the build, owns the host's
     destruction, so a build that dies leaves a host that the row's end (at the latest the watchdog's `build_timeout`, 150 min) releases.
2. **The adopted build skips the boot, not the checks.** `buildEnvironmentTemplate` with `adopt: { hostId, providerId, source,
   setupKey }`: the same admission check, `store.begin` (the row is the one-build-per-fingerprint arbiter; `already_building` still
   refuses), then no boot, no kept host and no second setup. It waits for the bake with the same `waitForBake` (the record must show
   the setup active with an accepted bake, the key `bakeFingerprintOf` computes must equal the row's key, the bake must report the
   default branch, and the record's cell must be the host's own cell), then the same seal (which waits for the bake's export,
   `bake_running`/`claim_live`), `template_empty` check, save (with the cancelled-save retry), promote. Identity is removed by the same
   seal before the save. The only differences: the bake is read from the **environment's own** setup record (`EnvironmentRecordBakeProbe`,
   `runtime_environment_setups`, and only the record whose key is the one the host ran: a newer setup yields `setup_superseded`), the
   replaced snapshot is deleted by the stranded pass an hour later instead of at once (the host was made from it and still runs), and
   the host is never kept (`keepBuildHost` applies to builds that boot).
3. **Nothing else enters a template (S-52).** `adoptSetupHost` adopts only when the environment's current record is the setup the
   host's bound key names (`boundKeyOfSetup(org, record.key) === boundKey`), is `active`, and its `refSource` is `default_branch`;
   a dev override, a blocked or newer setup adopts nothing. The host only ever served that setup (the hub places on a bound cell only
   its key), so no PR code ran on it. The hub's seal route accepts a cell bound to `setup:<org>/<32 hex>` as well as `template:<org>/<env>`
   (`FleetEnrollment.seal`); a Run's or a suite shard's cell is still refused `not_template`.
4. **The rebuild pass leaves such a setup alone while its host is up.** `TemplateBuildTrigger.onSetupFinished` (not a freshness
   refresh) returns when `FleetStore.hostLiveForBoundKey(boundKeyOfSetup(...))` says the setup's own host is still `requested`,
   `provisioning`, `bootstrapping` or `ready` (`template.deferred_to_setup_host`): without it, the pass, a minute after the setup, would
   boot the second host this section removes. Once the host is gone with no adoption the pass builds as before: that is the fallback.
5. **A setup host never starts a build of its own.** `waitForTemplate`'s sibling, `TriggeringTemplateResolver.resolve`, would start a
   booted build when a setup host finds no template; a setup host of an adopting pool reads it with `peek` instead.

**Failure.** A setup that ends blocked or failed is never adopted: no template row, the host is destroyed as before, the environment's own
setup record keeps the blocker and its card (nothing writes it but the worker), and `template.adopt_skipped` (`setup_blocked`) says why. A
build that fails after adoption (bake mismatch, `bake_failed`, `template_empty`, `save_failed`, a seal that times out) fails its row with the
same codes and backoff as any build; the old template keeps serving, the host is destroyed by the workflow, and the rebuild pass builds
again after the backoff by the old path (a booted build on a second host).

**What stays the old path (still two boots).** A freshness or `base_revision` refresh of a ready template, a Run's demand with no
template, a setup on a pool without template support (it runs as always and nothing is saved), and any setup whose host is already gone
when the pass reads it. These have no setup running to adopt, or no way to know it ended in time. `SetupHost.waitForRoom`,
`onWaitingForRoom` and `TemplateStore.touch` belong to the booted path and are unchanged; an adopted host's room wait is the per-run
create's own (`runtime_pool_demand`, section 7.0). One build per environment at a time: the trigger's in-process key (`environment_busy`)
and the row's `begin`. Watchdog: unchanged (`staleBuild` reads the row's `setup_host_id`, which is the per-run host's id and tag).

**Expected saving.** The second VM's boot and compose (about 16 min in the dev measurement) and the second setup are gone; the bake is
the setup's own. The time to a ready template becomes the setup's time plus the seal wait and the snapshot (about 13 min for 100 GB
there), 14:28 to about 14:50 instead of 15:05; one 32 GB host less per template (about $0.023 for 16 min at $0.0877/h).
Unmeasured until a live run: the snapshot of a host that served a setup claim directly.

#### 8.2.1 A Run host uses the template's bake

The template's bakes live in the cell's bake catalog (`state/bakes/catalog.json`), and every generation, image
(`kodus-bake/<cell>/<org>/<env>`) and volume names the cell id that made it. A Run host is a new cell with a new id on
a copy of that disk, so it found a catalog "of another cell" and crash-looped at start (`bake recovery: invalid
catalog`), and the Run failed `host_unavailable`. Two ways to fix it:

| | (a) Re-home on start | (b) Lineage id |
| --- | --- | --- |
| What changes | Retag every image to the new cell's names, copy every volume (Docker cannot rename one), rewrite the catalog | Bakes keep their names; the catalog's owner id is the lineage; ownership checks compare it, not the running cell |
| Cost at start | Copies the seeded data on every Run host: minutes and GB, the thing the template exists to avoid | None |
| Failure | A half-copied volume set | None new |

**Chosen: the names stay and the catalog is adopted** (a lineage in effect, without a new id: the cell that made the
bake is the owner, and it is already in the catalog and every name). Safety does not come from the catalog being on
the disk, which any disk copy carries, but from three checks the cell makes against what the hub told it:

1. **Only on a fleet host.** The seal unit (`kodus-cell-seal.service`, installed only by `cell-host.sh install
   --fleet-bootstrap`) is present and the cell is owned by Kodus (enrolled with a `kcf_` token). A self-hosted or
   static cell never adopts: it moves a catalog of another cell aside.
2. **Only the org the hub bound the host to.** `/cells/register` answers a fleet host with its token's `boundKey`
   (`run:<org>/<run>`, `template:<org>/<env>`, or a suite shard's `suite:<org>/<suiteRun>/<shard>`), over the TLS the
   cell verified against the hub CA. A suite host was left out of the pattern at first: every spec listing and shard
   quarantined the template's catalog as `foreign_cell` and built the environment cold (5 to 17 minutes before its first
   spec, against seconds from the bake). `cell register
   -bootstrap` writes it next to the certificate (`bound-key`), replacing or removing any file the template left. The
   org is parsed from it.
3. **Every generation is checked as before**, against the owner's id (ids, names, labels, volumes), and the generations
   of any other org are retired, and their images and volumes removed, never used.

A host that does not meet them (or a catalog that fails any check) is never fatal: the catalog is renamed
`catalog.json.foreign-<unix>` (one kept), the cell starts with an empty catalog and logs
`bake.catalog.quarantined reason=corrupt|unsafe|unreadable|foreign_cell|foreign_driver|invalid` with the generation
counts. A generation whose images or volumes are gone is retired at start (`bake.recovery.retired`) instead of
failing it. At start a Run host from a template logs `bake.catalog.adopted from=<template cell> org=<org> kept=N
retired=M`, then recovers the bakes of its org as any restarted cell does, and its first claim boots from them.
A template's seal and this adopt each log `bake.generation.held` per generation (`stage` `seal`|`adopt`, `current`, `images`, short `fingerprints`), and a claim whose build got no baked image logs `build.bake.miss` (`reason` `no_generation`|`fingerprint_absent`|`image_gone`, `generation`, `fingerprint`, `held`) and reports the boot phase `bake miss: <reason>` to the hub (dev 2026-12-06: an adopted template's base side built cold and nothing said why).
Before it checks them it waits, up to 3 minutes, for docker to list every image the catalog names and the cell's own
images every boot runs that only the disk can hold (holder, observer, builder, and the registry with that transfer,
when named by content id `sha256:<hex>`; one named by repository and digest is docker's to pull; `disk.images.waiting
missingCell=N missingBake=M`, then `disk.images.loaded` or `disk.images.missing`): a provider may report the host usable (boat did, removed 2026-12-04) and
the cell may start while it still loads the disk's docker images one by one, and a 2 GB bake image came 51 s after the
cell started. Without the wait the bake was retired and removed and the Run built its environment again. Every cell
waits for its own images, adopted catalog or not: a suite host took its first claim while the builder's image was
still loading, and its first build failed `builder_failed` (`No such image`). The sandbox, browser and helper images
are not waited for, since a host may lack them on purpose. New
bakes on that host keep the owner's names, so the catalog stays one lineage.

The environment's build cache (`cache/env/<key>`), its build state and its registry seed are keyed by the same owner
id (`Driver.envCell`), not by the host's own. They are on the copied disk under the template cell's id, so a key made
from the host's new id found nothing and the PR side built every step cold, `apt-get` included. Only an adopted catalog
changes the id, and every key also carries the org, which is the one the host is bound to. A template with no bake
catalog leaves the host nothing to learn the id from, and it builds cold.

Left over: artifacts a quarantined catalog named (its own cell's or a foreign one's) stay on the disk, because no
reaper rule lists a bake; the disk is deleted with the Run host. The microVM driver has its own checks (its owner and
snapshot ids) and does not adopt yet.

## 9. Adapters

### 9.1 `static`

Hosts registered by a person with `kcr_` (or by the installer). No create, no destroy, no controller: the pool has
`min`/`max` empty and the loop only writes status. Cordon works through the hub. This is what every self-hosted
install and every hybrid org runs today, renamed; an air-gapped install needs nothing new.

### 9.2 `agent37` (built, `apps/runtime/src/fleet/providers/agent37/`)

- Plain `fetch`, no SDK and no CLI: the Sandbox API (`https://api.agent37.com`), the exec plane (`https://sandbox.agent37.app`)
  and each instance's URL (`https://{id}.{instanceDomain}`). The key (`RUNTIME_AGENT37_API_KEY`) is the fleet's alone; it is never
  logged or returned, nor is agent37's message or detail. Every VM is `type: vm`, created from a template.
- Calls:
  - `create`: `POST /v1/instances` with `template` (the environment's template, else the class's `base`), `type`, `region`,
    `resources {cpu, memory, disk}`, `name`, `metadata` (`kodus.installation`, `kodus.pool`, `kodus.host`), `env`
    (`KODUS_ENROLL`), `network`, `auto_sleep`, `idle_timeout_seconds`, `auto_delete_seconds`. It answers once the VM runs (the call
    waits up to 10 minutes). agent37 has no idempotency key, so `create` first lists the installation's instances and returns the
    one already tagged with this host id. A network policy over agent37's 100 entries is refused (`network_policy_too_long`),
    never sent open or cut.
  - `get`: `GET /v1/instances/{id}` (deleting and deleted read as gone). `list`: `GET /v1/instances`, one page newest first,
    filtered by the installation tag in `metadata`. `destroy`: reads the host first, leaves one without this installation's tag,
    then `DELETE /v1/instances/{id}`.
  - `extend`: `PATCH /v1/instances/{id} {idle_timeout_seconds}` (300 s to a day), then one request to the host's URL, which
    resets agent37's idle clock whatever its edge answers.
  - `stop`: `POST /v1/instances/{id}/stop` (the disk stays, compute is released). `resume`: `PATCH {env}` with a fresh
    bootstrap, then `POST /v1/instances/{id}/start`; only from `stopped`.
  - `exec`: `POST /v1/instances/{id}/exec` on the exec plane: `sh -c` as the image's default user, answered with the exit code and
    both streams (512 KB each). agent37 takes no timeout, so the command runs under coreutils `timeout` (124 is a timed-out
    command), at most 600 s, and is never retried: a lost answer may have started it.
  - `quotas`: `GET /v1/billing` (`memory_limit_gb`, `past_due`) against the memory of the awake instances (section 6.3).
  - `images`: `save` is `POST /v1/instances/{id}/snapshot {name}` (a template, `saving` then `ready` or `failed`), `get` and
    `remove` are `GET` and `DELETE /v1/templates/{name}`.
- States: `provisioning`, `starting`, `restarting`, `updating`, `waking` → `pending`; `running` → `running`; `stopping` →
  `stopping`; `stopped` → `stopped`; `failed` → `failed`; `sleeping` → `failed` with reason `dead_man` (or `past_due`), because only
  an explicit stop makes a resumable `stopped` host; `deleting`, `deleted` and 404 → gone.
- Errors to `ProviderError` (`agent37-errors.ts`; only the code, the status and the wait leave it):

| agent37 | `ProviderError` | Controller |
| --- | --- | --- |
| `invalid_api_key`, `ip_not_allowed`; any 401 or 403 not named below | `unauthorized` | Breaker open, alarm |
| `insufficient_balance`, `instance_suspended`, `instance_limit_reached`, `tier_limit`; any 402 | `quota_exceeded` | No create. `instance_limit_reached` waits for room (6.3); the others fail the host `provider_refused` |
| `no_capacity`, `capacity_unavailable` | `capacity_unavailable`, 60 s wait when none is named | Retry the same host after the wait |
| `rate_limited` (`Retry-After`), `instance_saturated` (5 s); any 429 | `throttled` with the wait | Retry after the wait, never earlier |
| `invalid_request`, `forbidden`, `template_conflict`, `image_too_large`; any 400 or 422 | `invalid_class` | The pool's class is wrong for the account: breaker open |
| `try_again` (10 s), `provisioning_failed`, `image_ingest_failed`, `upstream_unreachable`, `host_mesh_not_ready`, `container_unreachable`, `container_unavailable`, `wake_timeout`, `wake_failed`, `internal_error`, any other status, network | `transient` | Retry |

- **The account** (the limits read 2026-12-03): memory awake at once, set by total top-ups (40 GB, 200 GB at $50, 800 GB at
  $250, 3,200 GB at $1,000); 100 network allow entries, no IPv6, private ranges always closed; a disk of 100 GB at most. The
  adapter reads `GET /v1/billing` for the pool's status and never spends a start to find out.
- The conformance suite runs on responses **recorded from the documented shapes** (`providers/agent37/testing.ts`
  `RecordedAgent37`, the shapes seen live named there). A live test runs only with `RUNTIME_AGENT37_LIVE_TEST=1`, a key and a base
  (`RUNTIME_AGENT37_LIVE_BASE`: one VM, about a cent); it is skipped by default.

### 9.3 `aws`

- Direct `RunInstances` (or `CreateFleet` type `instant`) with a launch template and `ClientToken`, not an Auto
  Scaling group. The controller chooses which host to drain, and gives each host its own token; an ASG chooses its own
  scale-in victim and stops warm instances before user data finishes, so it would need scale-in protection and
  lifecycle hooks to get back what a direct call already has (Karpenter and RunsOn launch directly for the same
  reason).
- Launch template: nested virtualization, one thread per core, IMDSv2 required with hop limit 1, encrypted gp3,
  `InstanceInitiatedShutdownBehavior=terminate`, tags. Built in OpenTofu on an AWS network foundation, with the
  controller's IAM role (`ec2:RunInstances` on that template only, `CreateTags` on create, `TerminateInstances` and
  `DescribeInstances` conditioned on the installation tag, no `iam:PassRole` beyond the host profile). An IAM simulator
  test (S-07).
- `awsec2` (frozen out of this tree) is a cell driver for one VM per claim. It is not a host provider and nothing here
  uses it.
- BYOC later: the same adapter with an assumed role in the customer's account (external id, the customer's
  subnets), the pool scoped to that org. The customer's hosts are then in their account and network.

### 9.4 `baremetal`

- Inventory from the class; each machine through Metal3's states (`available` → `provisioning` → `provisioned` →
  `deprovisioning`). `provision: pxe` re-images on `expireAfter` and on replacement; `provision: api:<name>` calls a
  bare-metal provider's reinstall and power API; `provision: none` is `externallyProvisioned`: the controller cordons
  and alarms, a person acts.
- Scale-in powers a machine off only when the provider bills by the hour; owned hardware stays on at `min`.
- The cell's disk watchdog frees space before it stops a claim and spares one that just turned ready; on a host whose
  state disk is a sparse file, set `-disk-outer-path` to the filesystem that holds it, and the template seal runs
  `fstrim` first so the saved disk does not carry every block ever written ([persistent-state.md](persistent-state.md) 3.5).
- Decommission wipes the state disk (`blkdiscard`) before the machine leaves the inventory.

### 9.5 Adding a provider

1. A class schema (zod) in `libs/runtime/fleet/classes/<kind>.ts` and its validation in `apply`.
2. The adapter in `apps/runtime/src/fleet/providers/<kind>/`, with its errors mapped to `ProviderError`.
3. The conformance suite against its recorded responses, plus one live run behind an opt-in variable.
4. The host image leg of the template pipeline (the recipe on that provider's base image).
5. A security row in section 11 and its credentials' scope written down.
6. A pool in the infra repository; validation through the product (step 13.5's checklist).

## 10. Self-hosted

| | Hybrid (Kodus control plane, customer hosts) | Full self-hosted |
| --- | --- | --- |
| Control plane | Kodus Cloud | The customer's install (hub, worker; runtime-fleet optional) |
| Pools | `org:<id>/default` static, and any named static pools the org registers | One static pool from the installer; optional cloud pools in the installer's values |
| Customer configures | Hosts that meet `cell preflight`; one `kcr_` per host from Settings → Cells, with a pool name; residency and `own_only` in Runtime settings | The installer profile (`docker-gvisor`, `docker-firecracker`, `kubernetes`); for an autoscaled pool, a provider credential in their own secret store and a class |
| Controller | Not in the customer's network. Kodus's controller never manages a hybrid org's hosts (no credentials of theirs) until BYOC | Not installed by default. Installed only for a cloud pool in the customer's own account, with the customer's credentials |
| Air-gapped | Not possible (the control plane is ours) | Static pool only: no provider API, no controller, the signed offline bundle as today |
| Placement default | `own_only` (data stays in the customer's network); overflow to Kodus pools only when the org turns it on | Every pool is the install's |

So the same three layers ship in both modes; only which providers are configured changes. A self-hosted customer
never needs agent37, AWS or any third party (ADR-048).

## 11. Cost and observability

### 11.1 Price

- Each host carries a price: its pool's `price.usdPerHostHour`, or the provider's figure at create when the adapter
  has one (agent37 size rate plus its disk, EC2 list price for the type and region). `runtime_hosts.usd_per_hour` is what a Run is
  priced with.
- `run-cost.ts` prices a claim on a shared-memory cell as today (share of the host's committed MB × host $/h); the
  host's $/h now comes from cell → host → pool instead of `API_RUNTIME_CELL_PRICES` (kept as the fallback for a cell with no
  host row, then removed). A static pool's price is the org's `machineUsdPerHostHour` (`settings.use-cases.ts:170`):
  the setting moves from "my hosts" to "my pool" and keeps its bounds (`MAX_USD_PER_HOST_HOUR`, `run-cost.ts:66`).
- Fleet overhead: host-hours no claim held (warm hosts, drains, boots). Shown per pool, never charged to a Run.

### 11.2 Metrics and events

Closed labels only (`apps/runtime/AGENTS.md` "Logs and metrics"): `runtime.fleet.hosts{pool,state}`,
`runtime.fleet.provider_calls{provider,op,outcome}`, `runtime.fleet.breaker{pool,state}`,
`runtime.fleet.host_ready_seconds{pool}` (create to first hello), `runtime.fleet.orphans_destroyed{provider}`,
`runtime.fleet.usd_per_hour{pool}`, `runtime.fleet.utilization{pool}` (committed MB-minutes / allocatable MB-minutes),
`runtime.fleet.demand_mb{pool}`. Every host transition is a row in `runtime_host_events` with its reason from a closed
set (`scale_up`, `warm`, `drift`, `expired`, `unhealthy`, `consolidated`, `orphan`, `admin`, ...), as claims have
`ClaimReason`. Alarms: breaker open, a host that never registered, an orphan destroyed, spend over the ceiling,
utilization under 20% for a day.

### 11.3 Screens (words only; the owner sees each before it is built)

1. **Kodus admin → Runtime fleet.** A table of pools: provider, region and residency, backend, hosts by state (ready,
   warm, launching, draining), min/max/warm, utilization over 24 h, $/h now and spend today, breaker state with its last
   error. A pool's page: its hosts (id, provider id, age, cell, live claims, state, $/h), its events newest first, and
   three actions: change min/max/warm (recorded, restated by the next `apply`), cordon the pool, drain one host.
2. **Org → Runtime settings → Where Runs run** (today's Cells page grows into it). The org's pools with their cells,
   Connect a cell with a pool name, cordon and revoke per cell; residency (`any`, `eu`, `us`) and the own-first,
   own-only and overflow choices, each with a one-line hint of what it does; the price per host-hour per pool, with the
   current default.
3. **Run page.** Each side's pool and provider next to its cell. A capacity wait names the pool and says "starting a
   host, ready about 14:32" when the pool is scaling, or "moved to <pool>" when it failed over.
4. **Org usage report.** Machine cost per pool, and for Kodus pools the list price used.

## 12. Security boundaries and blast radius

### 12.1 Per provider

| | agent37 | AWS (ours) | Bare metal | Customer host |
| --- | --- | --- | --- | --- |
| Who is root on the host | Our cell, and agent37 (its exec runs commands as the image's default user) and any holder of our agent37 API key | Our cell; AWS as hypervisor | Our cell; whoever has the room | The customer |
| PR code boundary | The cell's isolation driver (gVisor on the agent37 profile) + nftables + egress on the host; agent37's VM is only the floor | microVM, or gVisor; security group to the egress | microVM or gVisor | As today |
| Egress | Open at agent37 unless the class sets `agent37.network`: then agent37 enforces an allow list from outside the VM (the class's entries plus the environment's claim hosts, at most 100 in all; domains, `*.domain`, IPv4 and IPv4 CIDR, no IPv6; private ranges always closed), a second fence behind the cell's. Over the limit the create is refused, never sent open or cut | Ours + security groups + DNS firewall (`aws-cell`) | Ours + the site's firewall | Ours + theirs |
| Data that leaves to the provider | Checkout, build, service data and injected secrets in the Run host's memory and disk while the Run lives, nothing kept after the destroy; the environment template (default branch build, images, seeded data, no secrets, no identity) at rest in agent37's templates | Same, in our account | Same, on owned hardware | Never leaves the customer |
| Provider credential | agent37 key in runtime-fleet only; it can exec on every host, so it is as sensitive as a root key to the fleet: its own agent37 workspace, rotated on a schedule, never logged | runtime-fleet's IAM role, scoped by tag; hosts hold ECR pull only | Provider API key or PXE server, in runtime-fleet only | None |
| Co-tenancy | Not verified for agent37: the design treats the VM as shared hardware, so the cell's isolation is the boundary | Our instances; one thread per core on shared cells | Ours | Theirs |
| Blast radius of one host | Every claim on it; with `tenancy: org`, one org | Every claim on it (many orgs on a shared cell) | Same | One org |

Consequences written into the defaults:

- agent37 pools run the cell's `docker-gvisor` driver (no microVM pool exists on agent37 now), and a `perRun` host serves one Run, one setup or one suite shard of one org
  (`bound_key`), so an agent37 host never holds two orgs' claims. A setup's key is per setup, never per environment: the
  host id and its workflow derive from the key, so the next setup of the environment gets a host of its own, while
  Kody's repair boots, which share the setup's key, reuse the setup's host and its build cache. At about $0.10/h for a 4x32 with a 100 GB disk, a host per Run is cheap.
- An agent37 host's instance env carries `KODUS_ENROLL` and nothing else of ours: a single-use token, never an account secret. The
  base's entrypoint unsets it before dockerd and hostinit start, and agent37 never returns env; its exec still inherits it, which is
  why only a single-use token goes there.
- A pool admits every org its scope admits; `admission.allowOrgs` optionally restricts it to named orgs. Which orgs run
  at all is the product's release track and plan.

### 12.2 The S-cases this touches, and new ones

From the security suite ([isolation-p3-snapshots.md](isolation-p3-snapshots.md), "Placement, clock and the security suite"):

- S-01 (no IMDS or secret name reachable from a machine), S-02 (claims and host unreachable from a machine), S-03 and
  S-06 (egress and metadata names) are run on every host image of every provider before its pool takes a Run.
- S-07 (IAM) gains runtime-fleet's role. S-08 (reaper) and S-15 (cell identity) are unchanged on hosts.
  S-17 (signed cell update) holds: hosts are replaced by a new image, and a long-lived static host keeps `cell update`.

New cases, in the same suite:

| Case | Behaviour |
| --- | --- |
| F-01 | A host holds no provider credential: no agent37 key, no AWS key, no role able to create, list or destroy hosts |
| F-02 | A fleet token registers one cell, in its pool and as its host; reused, expired, or with another pool, it is refused and burned |
| F-03 | An org's `kcr_` token cannot create a `kodus` cell or join a Kodus pool; a fleet token cannot create an org's cell |
| F-04 | Only the fleet's CN may mint a fleet token or cordon through the internal routes |
| F-05 | A provider host the fleet has no row for is destroyed within the orphan grace; a hand-registered cell is cordoned, never destroyed |
| F-06 | Base and PR of one Run never land in two pools, through both placement paths |
| F-07 | An agent37 Run host is not in the instance list after a destroy, and no template was ever made from it (only a sealed setup host is saved) |

## 13. Build plan

agent37 first. Each step is a commit with its tests written first.

| # | Step | State | Tests |
| --- | --- | --- | --- |
| 1 | `libs/runtime/fleet`: the `HostProvider` port, `ProviderError`, the pool and class schemas with `lifecycle: perRun \| pooled`, a `fake` provider, the conformance suite | Built | Conformance on the fake; schema specs |
| 2 | Schema: `runtime_host_pools`, `runtime_hosts`, `runtime_host_events`, `runtime_pool_demand`; `pool_id`, `host_id`, `bound_key`, `cordoned_at` on cells and sessions; every cell backfilled into a static pool (`kodus-static`, `org:<id>/default`); the hub binds the pool at registration | Built | Migration spec; `pg-hub-store.integration.spec.ts` |
| 3 | Placement by pool: `libs/runtime/placement` (pure), the directory and the physical-admission path filter by pool list, cordon and bound key; base and PR in one pool; refusals name the pool; the demand row | Built | `candidatePools` tables; directory integration specs; the existing specs unchanged |
| 4 | Fleet tokens: `kcf_`, single use, bound to pool, host and Run, minted at `POST /internal/fleet/registration-tokens` by the fleet CN only (`RUNTIME_FLEET_ALLOWED_CNS`); `cell register -bootstrap` reads the file and deletes it | Built | Ledger and guard specs (F-02, F-03, F-04); Go `register_test.go` |
| 5 | `runtime-fleet` process: entrypoint, its own DBOS app, the reconcile loop under `DistributedLocks`, the `perRun` host workflow with the `fake` provider; layering rule | Built | Workflow specs (registration timeout, destroy on failure, TTL extension, restart idempotency); module-resolution case |
| 6 | agent37 adapter, recorded-response conformance, opt-in live test | Built | Conformance on recorded responses; error mapping table |
| 7 | Template step: setup host, wait for the bake, seal, save `kodus-env-…`, record, replace the older one | Interface and fake-tested flow; live part after the spike. Until then a Run host starts from its class's cell base (`agent37.base`, `kodus-cell-…`) and builds cold; a pool without a ready base is not scalable (`base_missing`) | Flow spec on fakes; `per-run-host.spec.ts`, `reconcile.spec.ts` |
| 7a | `runtime-fleet apply -f <dir>` (5.2): validates the file set, writes spec, hash and weight in one transaction; with no `-f`, the documents of `RUNTIME_FLEET_POOLS` | Built (20/11; env source 08/12); prune of pools no file names is not | `pool-apply.spec.ts`, `fleet-command.spec.ts`, `pool-apply.integration.spec.ts` |
| 7b | Deployable: nest project, image stage and bake target, dev compose profile `runtime-fleet` with its own client certificate | Built (20/11), except `package.json` `build:runtime`/`build:apps`, which the owner changes | `deployable.spec.ts` |
| 8 | agent37 live check (below, validation layer `agent37-live`) and the live template | Needs the key | — |
| 9 | microVM runs environments (`RunsEnvironments = true`) after the P3 review | Not started | fcregress, KVM suite |
| 10 | Screens (11.3), cost per pool | Not started; the owner sees each screen first | — |
| later | `pooled` loop (warm, consolidation, drift, drain for scale-in), AWS and bare-metal adapters, AMI/PXE pipelines | Documented in sections 7.1 to 7.3 and 9.3 to 9.5 | — |

**The agent37 live check** (needs an agent37 workspace key with memory room and a cell base from
`scripts/runtime/dev-agent37/build-cell-base.sh`; results go in a table like 13.1 once measured):

1. A VM from the cell base: `cell preflight` passing, the `hostinit` units up, the work dir on its XFS mount at every boot.
2. That `KODUS_ENROLL` reaches `/tmp/kodus-enroll.json` while the host has no identity, is gone before dockerd starts, and is not in a saved template.
3. The dead-man: an idle host sleeps after `ttlSeconds` without `extend`, a touched one does not, and one asleep is deleted after `deleteAfterSleepSeconds`.
4. A class with `network.allow`: a host reaches only the list and the claim hosts, and a PR that tries to leave it is blocked.
5. Time from create to the cell's first hello, from a template; reset and ready times; cost per Run.
6. A template build that waits for room (`waitForRoom`) when the account's memory is full, and ends `quota_exceeded` past its attempts.
7. Two Runs from a PR on demo-shop through `@kody runtime`.

### 13.1 Spike results, 2026-12-02

Measured on the previous provider (boat, removed 2026-12-04), on throwaway hosts with public images only. Each line is what was measured, not what boat documented; none of it describes agent37.

| Question | Result |
| --- | --- |
| `stop` then `resume` keeps the running machine | 1 in 4. The one kept (uptime, container start times and an in-memory counter continued) came back on the same physical machine in 1.6 s; the other 3 came back on another machine in 7.6 to 10.4 s, cold booted, containers recreated by boat's agent, Postgres in crash recovery. The disk survived every time |
| `fork` keeps the running machine | Never. Ready in 3.4 to 6.7 s from the source's last disk snapshot, cold boot; Postgres answered about 22 s after the fork started |
| Firecracker memory snapshot restores on another boat machine | Yes, on four physical machines: restore 10 to 32 ms, first response 0.3 to 1.6 s; CPU caveat in 8.2 |
| boat network policy confines a sandbox | Yes. `network set <id> allow --allow <IPv6 of another sandbox>`: that sandbox answers, the internet, Docker Hub and DNS do not; a domain entry allows only that domain and filters DNS by it; Docker containers inside obey it (enforced outside the VM, where the sandbox's sudo does not reach); a change applies to a running sandbox in about 1 s |
| boat inbound policy | `--inbound boat-only --allow-from <IPv6>` keeps every other sandbox out; `boat exec` keeps working |
| Sandbox to sandbox path | Global IPv6 only (the IPv4 `sshEndpoint` is NAT); the guest `ufw` denies inbound until the port is opened |
| Caveat for any confinement check | Ports 80 and 443 answer for every address through boat's proxy, which refuses hosts outside the policy (403): a bare TCP connect or `curl http://<ip>` succeeds while confined. Judge with TLS or a Host header |
| Key scopes | The fleet's key had 18 actions and no `network.write`; a policy change returns 403 `api_key_action_forbidden` |

**Release.** Steps 3 and 5 change durable workflow code (the worker's acquire records demand; the fleet's host
workflow is new): deploy them with a new `RUNTIME_RELEASE_VERSION`.

## 14. Decisions

Settled with the owner (17/11): the three layers, the port with adapters, host pools, placement by pool, one
enrollment with single-use fleet tokens, the static pool for self-hosted, and the first image-provider profile (`perRun`, the
environment template as a provider snapshot), now agent37's (boat was removed 2026-12-04).

Open, each built with the safe default:

1. **agent37 host size.** `4x32` (4 vCPU, 32 GB, $0.0877/h plus the disk). `4x16` and `8x64` are the other shapes, if a Run needs them.
2. **Customer data at rest in agent37.** Decided: no per-org list in infra; the product's release track and plan admit
   an org, and a pool may still name orgs in `admission.allowOrgs`.
3. **Memory snapshot in the template.** None: the agent37 profile runs `docker-gvisor` and the template holds the disk.
4. **Which Runs go to agent37.** Only `runtime` Runs (consumer `runtime` with a Run id). Setups, sandboxes and the
   template's own setup run where they run today, or on the template host. On a pool that builds templates, a default-branch
   environment setup's own host is the template host (section 8.2.4): one boot, not two.
5. **Order across pools.** Own pools first, then weight, then name. With no admitted fleet pool, placement is today's.
6. **Failed host.** The demand is marked failed and the Run gets `host_unavailable` (a blocker card) at once, not a
   45-minute wait.
7. **agent37 dead-man.** `ttlSeconds: 7200` (the idle timeout), extended every 5 minutes while the Run lives; `deleteAfterSleepSeconds: 3600`; `maxRunMinutes: 120`.
8. **Breaker.** 3 failed hosts in a row make the pool not scalable for 5 minutes.
9. **Memory above the account's limit.** A host that would pass `memory_limit_gb` is not made: its demand waits, open, until a host ends (6.3), a Run's before a suite shard's; a template build's setup host waits for room (`SetupHost.waitForRoom`, 60 x 30 s), then ends `quota_exceeded`.
10. **Physical admission with `perRun` pools.** The durable admission path filters by pool, cordon and bound key and
    records demand the same way, and splits a pair that does not fit one host into one ticket and one host per side
    like the legacy path; it stays opt-in (`RUNTIME_DURABLE_ADMISSION`).
11. **Where Kodus Cloud's pools are edited.** Files in the infra repository applied by `runtime-fleet apply`; no screen
    edits until the admin screen is approved.
12. **The process name.** `runtime-fleet`, beside `runtime-hub` and `runtime-worker`.
13. **Pooled lifecycle defaults** (when it is built): `expireAfter: 24h`, drain to the claims' hard expiry, direct
    `RunInstances` on AWS rather than an Auto Scaling group, on-demand capacity.

## 15. Sources

Read in the open browser on 2026-11-17:

- agent37, as read for the adapter on 2026-12-03: [VM instances](https://www.agent37.com/docs/agents-api/vm-instances),
  [instance network](https://www.agent37.com/docs/agents-api/instance-network),
  [errors](https://www.agent37.com/docs/agents-api/errors), and the Sandbox API pages for instances, exec, snapshots and
  templates, and billing (`https://www.agent37.com/docs/...`).
- The patterns in section 3, each linked in its row.
- boat, the previous provider (removed 2026-12-04): the measurements of section 13.1 were taken on it; its documentation is no longer a source.
- AWS: [ASG warm pool lifecycle](https://docs.aws.amazon.com/autoscaling/ec2/userguide/warm-pool-instance-lifecycle.html),
  [lifecycle hooks](https://docs.aws.amazon.com/autoscaling/ec2/userguide/lifecycle-hooks.html); nested virtualization
  as read in the Firecracker spike's round 3.
- This repository: [architecture.md](architecture.md), [isolation-architecture.md](isolation-architecture.md),
  [cell-distribution.md](cell-distribution.md), [self-hosted.md](self-hosted.md),
  [shared-baked-environments.md](shared-baked-environments.md), [gvisor-warm-fork-reset.md](gvisor-warm-fork-reset.md),
  [isolation-p3-snapshots.md](isolation-p3-snapshots.md), and the code cited in section 2.
