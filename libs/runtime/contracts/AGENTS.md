# libs/runtime/contracts

The shared vocabulary and the product↔Runtime contracts, defined once and imported by every side: the API and the product worker, the runtime-worker, the hub, the preview edge, the web (types only) and the protocol's Go constants. Pure schemas, constants and signing helpers. See [`libs/runtime/README.md`](../README.md) "contracts".

## Owns
- Vocabulary: `enums.ts` (expose kinds, blocker kinds, verdicts, finding kinds and intents, VM health, sides, claim states and `assertClaimTransition`, consumers, triggers, check conclusions, cell owners, recipe paths, fork policies).
- Commands that change Runtime state: `runtime-commands.ts` schemas, `runtimeCommandRoute` (Run lane or control lane), `runtimeCommandOutboxMessage`. `RuntimeSuiteRequested` and `RuntimeSuiteRetried` (the e2e suite, docs/runtime/e2e-suites.md) go on the Run lane, like a setup; `RuntimeSuiteBaselineSkipped` (the product tells the worker a queued baseline request cannot run, with a reason; control lane, `SuiteBaselineSkippedHandler`); `RuntimeSuiteSelectionChanged` (a person turns spec selection on or off, or resumes it after the shadow check paused it) is control and goes on the control lane, handled by `SuiteSelectionChangedHandler`; `suiteRunIdOfRun` (`derive-id.ts`) is the id of a Run's suite, shared by the worker's stage and the product's Run page; the worker's `SuiteRequestedHandler` and `SuiteRetriedHandler` consume them. A suite request carries one sealed download token per claim (`repoToken` and `moreRepoTokens`: the cell revokes a token once it fetched with it), the repository's `owner/name`, the PR's `changedFiles` and `removedFiles`, `targetId` (the id the product stored the publish target under, the Run's in Run mode) and `specs` for a retry. `FINDING_KINDS` includes `e2e_regression`.
- Internal HTTP contracts between the worker and the product: `run-plan.ts` (`checkPlanSubmission`), `planner-source.ts`, `model-turn.ts`, `recipe-author.ts`, `setup-repo-tokens.ts`, `env-session.ts` (signed requests), `sandbox.ts`, `preview.ts` (grants, cookies, tunnel tickets, settings), `external-findings.ts`.
- Evidence: `evidence.ts` keys, signed URLs and upload grants; `evidence-s3.ts` and `sigv4.ts` for an S3-compatible store.
- Kept checks (docs/runtime/kept-checks.md): `kept-check.ts`, the check a Run receives (`KeptCheckSchema`, `keptCheckProbe`), its outcomes and stale reasons, and the limits (`MAX_KEPT_CHECKS_PER_REPOSITORY`, `KEPT_CHECKS_BUDGET_MS`, `KEPT_CHECK_RESULTS_RETENTION_DAYS`).
- What a full commit id is: `commit-sha.ts` (`CommitShaSchema`, `isCommitSha`: 40 characters, or 64 in a SHA-256 repository). Every schema, key and URL that names a commit uses it; `commit-sha.spec.ts` fails on a rule written anywhere else.
- Shared bounds and shapes: `limits.ts`, `env-int.ts`, `machine-size.ts`, `isolation.ts`, `workspace.ts`, `authored-files.ts`, `browser-exploration.ts`, `probe-assertions.ts` (also the intent oracle's closed assertion set, its `$.a[0]`, `.length` and `every`'s `[*]` paths, `includes`, and its arithmetic, parsed by hand and never evaluated as code, and `isRouteInvariant`), `recipe-validation.ts`, `egress.ts`, `trace-context.ts`.
- The machine size's shape rule (`machine-size.ts` `runnableShapesOf`, `shapeFor`): the VM shape a size runs on, its own or the smallest larger runnable one, never smaller. Placement, the template trigger and the API's offer read only this, so they never disagree on where an environment runs. `MACHINE_SIZE_USABLE_MEMORY_MB` is what each size's cell grants (measured, XL estimated); the web mirrors it, so change both and the parity spec keeps them equal.
- Derived ids and digests that never change once shipped: `derive-id.ts` (pinned by `apps/runtime/src/shared/derived-ids.golden.spec.ts`).
- Cell registration tokens: `cell-token.ts`; refusal of public dev secrets in production: `production-secrets.ts` `assertProductionSecret`.
- Response views of the product's /runtime routes: `views/` ([its AGENTS.md](views/AGENTS.md)).
- Given requests (docs/runtime/run-path.md step 14): `probe-given.ts`, the data a probe's route needs before it runs (`Given`, `GIVEN_LIMITS`, captured values written as `{{name}}`). Control plane only: kept on the planned probe, never in the cell's wire `Probe`.

## Does not own
- The cell protocol's bodies: `libs/runtime/protocol`. Probe schemas: `libs/runtime/probe`. Outbox messages of a Run: `libs/runtime/run/run-messages.ts`.
- Where the API writes a command (`runtime-run-enqueuer.service.ts`, the use cases) and where the worker applies it (`apps/runtime/src/worker/commands`).

## Rules and limits
- Pure ([`AGENTS.md`](../AGENTS.md) "Dependency direction"); `crypto` only. It still imports `probe`, `protocol` (`strict-json`, `sandbox`, `messages`), `run` (`run-messages`, `sealed-secret`, `environment-setup`), `gate` (a type) and `entry-points` (a type), so a new import from those must not close a cycle.
- A command carries no plain token: the schemas require sealed ones.
- Shared vocabulary is added in `enums.ts` and derived elsewhere, never redeclared.
- The evidence key is built on the server from the authorized Run; only the step id, side and type come from outside, each from a closed set. An env_upload's `input` objects are keyed the same way under the env session's id (the worker draws their step ids). Read URLs last at most 5 minutes, upload grants at most 15.
- `testing.ts` (`InMemoryCellTokenStore`) is a test double: not in the barrel, never imported by production code.
- `runtime-commands.ts`'s header comment still says every command goes on the runtime_run queue; `runtimeCommandRoute` sends all but setups to the control queue.

## Where new code goes
- A new command: its schema and name in `runtime-commands.ts`, its route, the worker's handler, and the README "Queues" note if its lane is new.
- A new response view: `views/`, never next to its use case.
- A constant the Go cell needs: export it here and render it in `protocol/scripts/go-constants.ts`.

## Tests
- `node node_modules/jest/bin/jest.js --runInBand libs/runtime/contracts` (pure; `sigv4.spec.ts` uses the AWS examples).

<!-- module-map:start (generated by scripts/runtime/module-docs.mjs; do not edit) -->

## Module map

Files (46, tests apart): `authored-files.ts`, `blocker-signatures.ts`, `boundary-values.ts`, `browser-exploration.ts`, `browser-intent.ts`, `cell-token.ts`, `commit-sha.ts`, `container-credentials.ts`, `derive-id.ts`, `egress.ts`, `enums.ts`, `env-int.ts`, `env-session.ts`, `environment-bindings.ts`, `evidence-s3.ts`, `evidence.ts`, `external-findings.ts`, `fleet-token.ts`, `index.ts`, `isolation.ts`, `json-text.ts`, `kept-check.ts`, `limits.ts`, `login-session.ts`, `machine-size.ts`, `model-turn.ts`, `other-environments.ts`, `planner-source.ts`, `preview.ts`, `probe-assertions.ts`, `probe-given.ts`, `probe-issue.ts`, `production-secrets.ts`, `recipe-author.ts`, `recipe-validation.ts`, `repo-token-bundle.ts`, `run-plan.ts`, `runtime-commands.ts`, `sandbox.ts`, `setup-repo-tokens.ts`, … and 6 more

Imports these Runtime modules:

- [`libs/runtime/entry-points`](../entry-points/AGENTS.md)
- [`libs/runtime/gate`](../gate/AGENTS.md)
- [`libs/runtime/probe`](../probe/AGENTS.md)
- [`libs/runtime/protocol`](../protocol/AGENTS.md)
- [`libs/runtime/redaction`](../redaction/AGENTS.md)
- [`libs/runtime/run`](../run/AGENTS.md)

Imported by:

- [`apps/runtime/src/e2e`](../../../apps/runtime/src/e2e/AGENTS.md)
- [`apps/runtime/src/edge`](../../../apps/runtime/src/edge/AGENTS.md)
- [`apps/runtime/src/fleet`](../../../apps/runtime/src/fleet/AGENTS.md)
- [`apps/runtime/src/fleet/template`](../../../apps/runtime/src/fleet/template/AGENTS.md)
- [`apps/runtime/src/hub`](../../../apps/runtime/src/hub/AGENTS.md)
- [`apps/runtime/src/hub/claims`](../../../apps/runtime/src/hub/claims/AGENTS.md)
- [`apps/runtime/src/hub/enrollment`](../../../apps/runtime/src/hub/enrollment/AGENTS.md)
- [`apps/runtime/src/hub/http`](../../../apps/runtime/src/hub/http/AGENTS.md)
- [`apps/runtime/src/shared`](../../../apps/runtime/src/shared/AGENTS.md)
- [`apps/runtime/src/shared/admission`](../../../apps/runtime/src/shared/admission/AGENTS.md)
- [`apps/runtime/src/shared/evidence`](../../../apps/runtime/src/shared/evidence/AGENTS.md)
- [`apps/runtime/src/shared/observability`](../../../apps/runtime/src/shared/observability/AGENTS.md)
- [`apps/runtime/src/shared/persistence`](../../../apps/runtime/src/shared/persistence/AGENTS.md)
- [`apps/runtime/src/worker`](../../../apps/runtime/src/worker/AGENTS.md)
- [`apps/runtime/src/worker/agent`](../../../apps/runtime/src/worker/agent/AGENTS.md)
- [`apps/runtime/src/worker/commands`](../../../apps/runtime/src/worker/commands/AGENTS.md)
- [`apps/runtime/src/worker/consumer`](../../../apps/runtime/src/worker/consumer/AGENTS.md)
- [`apps/runtime/src/worker/dbos`](../../../apps/runtime/src/worker/dbos/AGENTS.md)
- [`apps/runtime/src/worker/env`](../../../apps/runtime/src/worker/env/AGENTS.md)
- [`apps/runtime/src/worker/env-session`](../../../apps/runtime/src/worker/env-session/AGENTS.md)
- [`apps/runtime/src/worker/evidence`](../../../apps/runtime/src/worker/evidence/AGENTS.md)
- [`apps/runtime/src/worker/intent`](../../../apps/runtime/src/worker/intent/AGENTS.md)
- [`apps/runtime/src/worker/persistence`](../../../apps/runtime/src/worker/persistence/AGENTS.md)
- [`apps/runtime/src/worker/preview`](../../../apps/runtime/src/worker/preview/AGENTS.md)
- [`apps/runtime/src/worker/run`](../../../apps/runtime/src/worker/run/AGENTS.md)
- [`apps/runtime/src/worker/sandbox`](../../../apps/runtime/src/worker/sandbox/AGENTS.md)
- [`apps/runtime/src/worker/setup`](../../../apps/runtime/src/worker/setup/AGENTS.md)
- [`apps/runtime/src/worker/suite`](../../../apps/runtime/src/worker/suite/AGENTS.md)
- [`libs/runtime-publish/application`](../../runtime-publish/application/AGENTS.md)
- [`libs/runtime-publish/domain`](../../runtime-publish/domain/AGENTS.md)
- [`libs/runtime-publish/infrastructure`](../../runtime-publish/infrastructure/AGENTS.md)
- [`libs/runtime/api`](../api/AGENTS.md)
- [`libs/runtime/api/application`](../api/application/AGENTS.md)
- [`libs/runtime/api/application/e2e-repair`](../api/application/e2e-repair/AGENTS.md)
- [`libs/runtime/api/application/recipe-author`](../api/application/recipe-author/AGENTS.md)
- [`libs/runtime/api/application/use-cases`](../api/application/use-cases/AGENTS.md)
- [`libs/runtime/api/domain`](../api/domain/AGENTS.md)
- [`libs/runtime/api/infrastructure`](../api/infrastructure/AGENTS.md)
- [`libs/runtime/api/infrastructure/a2a`](../api/infrastructure/a2a/AGENTS.md)
- [`libs/runtime/blockers`](../blockers/AGENTS.md)
- [`libs/runtime/blockers/rules`](../blockers/rules/AGENTS.md)
- [`libs/runtime/contracts/views`](views/AGENTS.md)
- [`libs/runtime/entry-points`](../entry-points/AGENTS.md)
- [`libs/runtime/environment`](../environment/AGENTS.md)
- [`libs/runtime/fleet`](../fleet/AGENTS.md)
- [`libs/runtime/gate`](../gate/AGENTS.md)
- [`libs/runtime/placement`](../placement/AGENTS.md)
- [`libs/runtime/planner`](../planner/AGENTS.md)
- [`libs/runtime/probe`](../probe/AGENTS.md)
- [`libs/runtime/protocol`](../protocol/AGENTS.md)
- [`libs/runtime/protocol/scripts`](../protocol/scripts/AGENTS.md)
- [`libs/runtime/run`](../run/AGENTS.md)
- [`libs/runtime/suite`](../suite/AGENTS.md)
- [`libs/runtime/telemetry`](../telemetry/AGENTS.md)

<!-- module-map:end -->
