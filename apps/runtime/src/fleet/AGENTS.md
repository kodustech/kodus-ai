# apps/runtime/src/fleet

runtime-fleet (docs/runtime/host-providers.md §4.1, §7.0): the process that makes and removes the hosts cells run on. A reconcile loop under the cluster lock reads the Runs that asked a `perRun` pool for room (`runtime_pool_demand`), and one DBOS workflow per host (`fleet.perRun:<hostId>`, in its own DBOS application `kody-runtime-fleet` and system database) creates it from the environment's template, waits for its cell to register, serves the Run, then retires the cell and destroys the host.

## Owns
- `main.ts`, `runtime-fleet.module.ts`: the entrypoint and wiring (config from `shared/config.ts` `loadFleetConfig`). With arguments, `main.ts` runs a one-shot command instead (`fleet-command.ts`, config `loadFleetApplyConfig`: the database only).
- `fleet-command.ts` `runFleetCommand`, `pool-apply.ts`: `runtime-fleet apply -f <file|dir> [--dry-run]` (§5.2), the one way to create or change a pool. `resolvePoolDocuments` checks the whole file set (classes resolved by name, the schema, an adapter for the provider, an agent37 pool's `admission.allowOrgs` and cell base, no duplicate id) and `PgPoolSpecWriter` writes it in one transaction: spec, spec hash, weight. It never writes status, cordon or hosts, never deletes a pool, and refuses a provider change under the same pool id.
- Deploy: the `runtime-fleet` project in `nest-cli.json`, the `runtime-fleet` stage of `docker/Dockerfile` and bake target, the `runtime-fleet` compose profile (client certificate `fleet.pem`, CN `runtime-fleet`, from `scripts/runtime/dev-ca.sh`). `deployable.spec.ts` checks all of them.
- `per-run-host.ts` `runPerRunHost`: the perRun lifecycle as a deterministic workflow body (steps and durable sleeps injected). It serves any bound key the demand names: a Run's (`run:`) or one shard of an e2e suite run (`suite:<org>/<suiteRun>/<shard>`, one host per shard, docs/runtime/e2e-suites.md section 5). A suite shard's host is kept while its demand is live, through the gap between its first pass and its re-run, and retired when the suite run ends its demand (`PgSuiteDemand.end`). A `warm:` key (host-providers.md 7.0.1) makes a host that waits bound to no Run (`keepWarm`) until the reconcile pass rebinds its row to a Run; idle expiry, a rebuilt template or the setting removed take it back.
- `fleet-engine.ts` `FleetEngine`: the DBOS registration and launch; `perRunWorkflowId`.
- `reconcile.ts` `reconcileOnce`: demand to workflows, pool status (breaker, provider quotas), the orphan pass. `fleet-reconciler.ts`: its timer under `DistributedLocks`.
- `fleet-store.ts` `PgFleetStore`: hosts, host events, pool status, the fleet's side of demand; `fleetHostId`, `HOST_FAILURES`, `HOST_REASONS`.
- `provider-account-signal.ts`: the one ops line for a refusal of Kodus's own provider account (`fleet.provider.account_refused`: no balance, suspended, credentials; never a full account), logged by a Run host's create (`per-run-host.ts`) and a template's (`template/setup-host.ts`).
- `hub-fleet-client.ts`: the hub's `/internal/fleet/*` routes over mTLS with the fleet's own certificate.
- `providers/`: the provider registry and the adapters.

## Does not own
- Which cell takes a claim and the demand row's writer: `shared/persistence/cell-directory.ts` (the worker).
- Cell identity: the hub mints `kcf_` tokens and registers cells (`hub/enrollment/fleet-enrollment.ts`).
- The port, schemas and fake provider: `libs/runtime/fleet`.

## Rules and limits
- Imports `shared/` and `libs/*` only, never `hub/` or `worker/` (`shared/module-resolution.spec.ts`).
- The only process that holds a provider credential. The worker never calls a provider.
- Workflow code is deterministic: clocks and I/O inside a step, step names from the loop index. A step output never holds a usable secret: the fleet token is sealed to the host (`sealSecret`) in the step that mints it and opened only inside the create step.
- The host row is written before any provider call; every host is tagged with the installation, pool and host id; the orphan pass lists the provider first, then reads the rows, and destroys a tagged host no live row names (the other order destroys a host made between the reads).
- An agent37 Run host starts from its environment's template, else from its class's cell base (`agent37.base`, `kodus-cell-…`, never an environment template); an agent37 pool whose base is missing or not a ready saved image is not scalable (`base_missing`), so placement moves Runs on.
- A host is kept while its demand is live or a claim holds it, with one exception: the Run or suite run its bound key names ended (`consumerEnded`: `runtime_runs` terminal or `runtime_suite_runs.finished_at`) more than `endedGraceMs` ago, its demand is gone, and no claim on it is held for diagnosis. What still holds it is a claim nobody released; the host moves `terminating` with reason `abandoned`. The consumers release and end their demand on every way out (`releaseClaims`, the suite engine's `cleanup`); this is the net for a miss.
- The template trigger's environment key (`TemplateBuildTrigger.inflight`, one build per `org/environment`) is per process: it is taken in the tick of the decision, before any await, released on every outcome of the build, and given up on after `HARD_EXPIRY_MINUTES.setup` plus a margin if the build never settles (`template.key_expired`; the hung build is not killed). Across fleet replicas the dedupe is the template row's `begin` (per fingerprint, `already_building`) and a build writes only while `stillBuilding` says the row is its own. That is the known limit: two replicas can build two fingerprints of one environment. A database lease is reopened only with a recorded multi-replica incident (plan-status).
- `spare-hosts.ts`: stopped spare hosts (host-providers.md 7.0.2, `perRun.spares`). `refillSpares` (reconcile pass, idle passes only) creates hosts from the ready template with no bootstrap and stops them (`runtime_spare_hosts`, `creating` then `stopped`); a `run:`/`suite:` host made from that template takes one (`in_use`) and resumes it with its own token in step `spare.resume` (60 s, else destroyed and created), then drops the row (`spare.row`) once its host row names the provider id. `sweepSpares` runs on the orphan pass; the orphan pass spares spare tags and live hosts' provider ids. A resumed spare is never kept.
- An environment setup's host (`setup:` bound key) of a pool that builds templates is offered to the template build when its setup ends (`PerRunHostDeps.adopter`, `serve`'s `adopt:<n>` steps, `ADOPT_WAIT_MS`), and kept while a `building` template row names it (`FleetStore.templateBuildOnHost`), past `maxRunMinutes` and with its cell sealed away; it is destroyed by this workflow's teardown once the row ends (host-providers.md §8.2.4). A setup host reads its template with `peek`, never the build trigger. A setup host no build adopted (expired, failed, abandoned, `ADOPT_WAIT_MS` gone, `no`) tells the build after its teardown (`SetupHostAdopter.ended`, step `adopt.ended`, `TemplateBuildTrigger.setupHostEnded`), which starts the build the old way; `onSetupFinished` defers to a live setup host only when its provider is the image provider's. After an adopted build ends, the setup's other admitted image pools are started. The new durable steps (`adopt:<n>`, `adopt.ended`) need a new `RUNTIME_RELEASE_VERSION` on deploy.
- A Run's host (`run:` bound key, agent37) is not made while the environment's template is `building`: `waitForTemplate` polls `TemplateResolver.build` every `serveCheckMs`, ends the wait when the Run stops asking, and fails the demand `template_failed` (never counted by the pool's breaker) when the build ends `failed` with `bake_failed`; any other failure boots cold. A suite shard's host never waits. Adding it adds durable steps (`template.build:<n>`, `template.after`, `clock.after_template`): deploy under a new `RUNTIME_RELEASE_VERSION`.
- A running host not registered after `perRun.repairAfterSeconds` gets one `exec` repair (step `repair`); one not registered at `registrationTimeoutSeconds` is torn down and replaced once (host row `<hostId>-r1`, every step name suffixed `@r1`, first host's names unchanged), a warm host never. Adds durable steps (`repair`, `replace.host.failed`, `*@r1`): deploy under a new `RUNTIME_RELEASE_VERSION`.
- Destroy on any failure, and say why on the demand row (`HOST_FAILURES`), so the Run gets `host_unavailable` instead of waiting.
- Teardown runs on every way out of the workflow (a `finally`). Retire and destroy are tried on their own, each step retried (`FLEET_STEP_RETRY`, which every row, poll and hub step of the workflow uses, so a blip never costs a Run its host), and what did not go through is tried again after a durable sleep for `TEARDOWN_BOUND_MS`; past it the host row is `failed` with `teardown_failed` and the workflow ends in error.
- A durable workflow change ships with a new `RUNTIME_RELEASE_VERSION`.
- The `pooled` lifecycle (warm, consolidation, drift, drain) is documented, not built: reconcile marks such a pool `lifecycle_not_built`.

## Where new code goes
- A provider: `providers/<kind>/`, registered in `runtime-fleet.module.ts` `providersOf`, with a conformance spec.
- A new reason a host fails: `HOST_FAILURES`, and the Run's blocker card (`libs/runtime/blockers/rules/cell.ts` `hostUnavailableRule`) if it needs its own words.

## Tests
- `per-run-host.spec.ts`, `reconcile.spec.ts`, `pool-apply.spec.ts`, `fleet-command.spec.ts`, `deployable.spec.ts` (pure, with `testing.ts`); `fleet-engine.integration.spec.ts`, `pool-apply.integration.spec.ts` (real Postgres, `RUNTIME_IT_DATABASE_URL`).
- `deployable.spec.ts` keeps one `it.failing` for the package.json build scripts until they build `runtime-fleet`; turn it into `it` then.

<!-- module-map:start (generated by scripts/runtime/module-docs.mjs; do not edit) -->

## Module map

Files (16, tests apart): `egress-hosts.ts`, `fleet-command.ts`, `fleet-engine.ts`, `fleet-metrics.ts`, `fleet-reconciler.ts`, `fleet-store.ts`, `host-logs.ts`, `hub-fleet-client.ts`, `main.ts`, `per-run-host.ts`, `pool-apply.ts`, `provider-account-signal.ts`, `reconcile.ts`, `runtime-fleet.module.ts`, `spare-hosts.ts`, `testing.ts`

Imports these Runtime modules:

- [`apps/runtime/src/fleet/providers`](providers/AGENTS.md)
- [`apps/runtime/src/fleet/providers/agent37`](providers/agent37/AGENTS.md)
- [`apps/runtime/src/fleet/template`](template/AGENTS.md)
- [`apps/runtime/src/shared`](../shared/AGENTS.md)
- [`apps/runtime/src/shared/observability`](../shared/observability/AGENTS.md)
- [`apps/runtime/src/shared/persistence`](../shared/persistence/AGENTS.md)
- [`libs/runtime/contracts`](../../../../libs/runtime/contracts/AGENTS.md)
- [`libs/runtime/fleet`](../../../../libs/runtime/fleet/AGENTS.md)
- [`libs/runtime/placement`](../../../../libs/runtime/placement/AGENTS.md)
- [`libs/runtime/protocol`](../../../../libs/runtime/protocol/AGENTS.md)
- [`libs/runtime/redaction`](../../../../libs/runtime/redaction/AGENTS.md)
- [`libs/runtime/run`](../../../../libs/runtime/run/AGENTS.md)
- [`libs/runtime/run/adapters`](../../../../libs/runtime/run/adapters/AGENTS.md)
- [`libs/runtime/telemetry`](../../../../libs/runtime/telemetry/AGENTS.md)

Imported by:

- [`apps/runtime/src/fleet/template`](template/AGENTS.md)

<!-- module-map:end -->

- Room order (`reconcile.ts`): a Run's host, then an environment setup's host, then any suite shard (baseline and shadow included), each oldest first. Within each of these classes, when two or more organizations wait for room, `fairOrder` first gives each org up to its fair share of the pool (capacity, the hosts held plus the room, split between the orgs with open demand, at least `RUNTIME_FLEET_ORG_MIN_HOSTS`; the hosts an org already holds count), then the room left to anyone, oldest first: one org alone still gets the whole pool. A suite plans its shards under the same share (`PlacementSuiteDemand.fairShare`). A Run's host that is still waiting for its template (`requested`, no machine) is not in the account's count, so its slot is reserved: a suite shard behind it in the pass does not take it (dev 2026-12-06: a baseline took the only slot while the Run's host waited for the template). A baseline takes room in any pass where no Run keeps one. The same order holds after the pass, in the host workflow (`per-run-host.ts` `runWaitsForMachine`): a suite shard's host whose create was refused for room sends no new create while a Run of the pool waits for a machine (no host yet, or a host `requested` with none); it logs `fleet.host.yields_to_run` and asks again a room wait later, within the pool's `roomWaitSeconds` (dev 2026-12-07: whichever waiting create came first after a host ended took the account's one slot). A suite host already running is not preempted: a Run-mode suite ends with its Run (`settleSuiteStage`), a baseline runs to its end.
