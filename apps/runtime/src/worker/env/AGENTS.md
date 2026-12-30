# apps/runtime/src/worker/env

How the runtime-worker reaches cells: the adapter of the `EnvironmentRuntime` port (`libs/runtime/environment`) over the hub's internal listener, and the waits around an acquire. It runs in the runtime-worker, inside the steps of Runs, setups, env sessions, previews and sandboxes; the worker never dials a cell, a cloud API or SSH (architecture.md, "Processes and their boundaries").

## Owns
- The HTTP client to the hub: `hub-environment-runtime.ts` `HubClient.post` (mTLS with the worker certificate, `mtlsPost`; per-route deadlines; a refused connection sent again for about a minute and a half, `HUB_REFUSED_RETRY_MS`; 409 as `HubRefused`, 502/503/504 as `CellUnavailableError`, a dropped connection as `HubUnreachableError`), and finding the replica that holds a cell or claim (`replicaForCell`, `replicaForClaim`, `reserveCell` over `CellDirectory`).
- One environment client per Run or setup: `HubEnvironmentClient` (`acquire`, `progress`, `probe`, `exec`, `exploreBrowser`, `reset`, `snapshotRound`, `renew`, `upload` (`/internal/claims/:id/upload`), `status` (only the client's own org, from `HubRunContext.health`, which `run-deps.factory.ts` `healthOfSetup` builds from the setup record of the same org), `release`, `bake`, `poolTarget`). The acquire picks the cell (the pool's cell first, the other side's backend for a Run's second side, `sameBackendAs`), opens the repo token, and, for a suite shard (`consumer: 'suite'`), hands the placement the suite run and shard (`AcquireRequest.suiteRunId`, `shard`; stripped from the wire like `boundKey`) so its own perRun host is made and used. It blocks before sending anything when a workspace member has no token (`workspaceTokenMissing`), the primary's alias does not match (`workspacePrimaryAlias`) or no cell has room (`capacityBlocked`). Every blocked acquire it returns goes through `libs/runtime/environment/typed-blocker.ts` `typedBlocked`: a kind this worker does not know reads `unknown`, and each blocker carries the catalog's `title`, `evidence` and `fixes`.
- Source tickets: `fetchOf` (async) opens each repository's token at the start of the acquire, before `reserveCell` or the admission ticket is used, and the boot's timeout is counted after it. Every source ticket (`isSourceTicket`, an org's personal GitHub token stays in the product), primary and members in parallel, goes to `source-stager.ts` `ProductSourceStager` with the identity the worker expects (`organizationId`, and `repositoryId` when known plus `repositoryName`; a preview or a session send the name only). Per repository: (a) it authorizes the ticket at the product (`SOURCE_AUTHORIZE_PATH` on `RUNTIME_LLM_GATEWAY_URL`, body `{ ticket, sha, organizationId, repositoryId?, repositoryName? }`), which answers the source scope (32 hex, opaque, computed only by the product); 410 is `source_expired`, 400/401/403/404 `source_unavailable` without retry, 5xx and network retried; (b) only then it reuses the object of the org, scope and commit when it is younger than 12 h and carries its digest (`reusableSource`, `SOURCE_REUSE_MAX_AGE_MS`): a refused authorize never reuses; (c) else it redeems the ticket (`SOURCE_REDEEM_PATH`, same body), refuses an answer whose `SOURCE_SCOPE_HEADER` is missing or not the authorized scope (`source_unavailable`, no upload starts, not retried) and streams the answer into the bucket with a multipart upload (`S3ObjectClient.putStreamMultipart`, 8 MiB parts, at most two in memory, no file), computing SHA-256 and size on the way, then writes them as object metadata (a copy onto itself pinned to the ETag). 3 tries in all on a 5xx (a 503's `Retry-After` honoured, at most 30 s), a network failure, a body cut short or an S3 5xx, within one 10 min deadline; 2 GiB cap. The key is `sourceObjectKey` (`sources/<org>/<scope>/<sha>.tar.gz`). The hub gets `repoSource { kind: 'hub', key, sha256, size }`, and `reserveCell` asks `requiredFeatures: ['hubSource']`; a directory refusal `feature_unavailable` is `platform:source_unavailable`, or `platform:sha256_commits_unsupported` when the claim asked `sha256Commits`. A product 410 blocks the claim `platform:source_expired` (a setup asks new tokens and boots again, `setup/boot-once.ts`); any other failure, or no stager (no S3 store or no product URL), `platform:source_unavailable`, before anything is reserved or sent. The ticket, the scope and the key are never in a blocker or a log; the ticket never in a return value.
- Hub calls that are not one claim: `HubEgressPolicyPusher` (egress allowlist to every replica), `HubPoolTargetSender`, `HubClaimReleaser`, `HubCellDataPurger` (the org purge's cell leg, one call per replica that holds a connected cell), `HubRunStreamPurger` (its stream leg, one call to the hub's address; a 404 is null), `HubRunEventSink` (Run events to the hub's stream; dropped and counted after a few tries).
- Waiting for room: `capacity-wait.ts` `acquireWaitingForRoom` asks again with the same idempotency key on a capacity refusal and on `cell_lost` (`CELL_LOST_WAIT_MS`), and stops on cancellation or deadline. No host connected for the org on the first ask (`NoCellConnectedError`) ends the claim at once as `NO_CELL_CONNECTED` (the `cell_unavailable` card); later, a pause. A refusal for room carries `Blocked.capacity` `hosts`, `cap` and `nextFreeAt` (the earliest hard expiry of a live claim on the full cells, an upper bound) from `cell-directory.ts` `reserveCellFor`. A refusal with `Blocked.capacity.awaitingTemplate` (the fleet holds the Run's host back while the environment's template builds; the Run page says "waiting for the environment to be prepared") holds the deadline open up to `TEMPLATE_WAIT_MAX_MS` (3 h, the build's own takeover age) counted from the first round, so the Run is not `timed_out|capacity` mid-build (dev 2026-12-05); a failed build still ends the claim at once as `host_unavailable` (`template_failed`).
- A restored claim's lease: `claim-liveness.ts` `checkClaimLease` renews it inside the work step and records failures as closed data (`ClaimLeaseFailure`), thrown outside the checkpoint (`throwClaimLeaseFailure`).
- The ready check: `ready-check.ts` `waitUntilReady` (the health path under 500; in a Run, the same 5xx `STABLE_ERROR_TRIES` times in a row counts as up).
- Durable admission's placement: `physical-admission-client.ts` `HubPhysicalAdmissionClient` (`/internal/cells/:id/admission/*`).

## Does not own
- What the hub does with a claim: `apps/runtime/src/hub/claims`. Cell choice rules and slot reservation: `shared/persistence/cell-directory.ts`. Admission stores and contract: `shared/admission`.
- The port and its result types: `libs/runtime/environment`. Errors shared with the hub: `shared/errors.ts`.

## Rules and limits
- `upload` signs one read URL per file (`run-evidence.ts` `evidenceReadUrl`, the same store as the upload grants, at most 5 minutes) only for a `contentRef` that is a canonical evidence key of the client's own org; any other is `upload_failed` before the hub. No evidence store (`evidenceReads` unset): `upload_unavailable`.
- The repo token is opened only inside `HubEnvironmentClient.acquire`, and only after the tenant, the workspace and any admission ticket are checked ([apps/runtime/AGENTS.md](../../../AGENTS.md) "Secrets", [README "Sealed tokens"](../../../README.md#sealed-tokens)).
- Every claim route carries `organizationId` (and the Run) ([apps/runtime/AGENTS.md](../../../AGENTS.md) "Tenant scope").
- Only `ECONNREFUSED` is retried by `HubClient.post`: the request never reached the hub. Network errors are decided on the error `code`, never the message (`isNetworkError`).
- A hub answer over 4 MiB (`MAX_RESPONSE_BYTES`) or not a JSON object is an error; a 503 is `MemberCleanupPendingError` only for the strict structured cleanup body.
- `cell_unavailable` and `transport_lost` say nothing about the guest ([README "Transport and machine facts"](../../../README.md)).
- A refused admission ticket is capacity lost (`AdmissionCapacityLostError`), never a PR regression.

## Where new code goes
- A new hub route the worker calls: a method on `HubEnvironmentClient` (or its own small class over `HubClient`), the route in `hub/http/internal.controller.ts`, and the method on `EnvironmentRuntime` when Runs or setups use it.
- A new wait or retry around an acquire: `capacity-wait.ts`, keeping the same idempotency key on every round.

## Tests
- `API_NODE_ENV=test npx jest apps/runtime/src/worker/env` (no services; a fake `postImpl` stands for the hub). `hub-environment-workspace.spec.ts` covers multi-repository acquires, `admission-pinning.spec.ts` the admission ticket.

<!-- module-map:start (generated by scripts/runtime/module-docs.mjs; do not edit) -->

## Module map

Files (7, tests apart): `admission-errors.ts`, `capacity-wait.ts`, `claim-liveness.ts`, `hub-environment-runtime.ts`, `physical-admission-client.ts`, `ready-check.ts`, `source-stager.ts`

Imports these Runtime modules:

- [`apps/runtime/src/shared`](../../shared/AGENTS.md)
- [`apps/runtime/src/shared/admission`](../../shared/admission/AGENTS.md)
- [`apps/runtime/src/shared/evidence`](../../shared/evidence/AGENTS.md)
- [`apps/runtime/src/shared/observability`](../../shared/observability/AGENTS.md)
- [`apps/runtime/src/shared/persistence`](../../shared/persistence/AGENTS.md)
- [`apps/runtime/src/worker`](../AGENTS.md)
- [`apps/runtime/src/worker/agent`](../agent/AGENTS.md)
- [`apps/runtime/src/worker/run`](../run/AGENTS.md)
- [`apps/runtime/src/worker/secrets`](../secrets/AGENTS.md)
- [`libs/runtime/blockers`](../../../../../libs/runtime/blockers/AGENTS.md)
- [`libs/runtime/contracts`](../../../../../libs/runtime/contracts/AGENTS.md)
- [`libs/runtime/environment`](../../../../../libs/runtime/environment/AGENTS.md)
- [`libs/runtime/placement`](../../../../../libs/runtime/placement/AGENTS.md)
- [`libs/runtime/probe`](../../../../../libs/runtime/probe/AGENTS.md)
- [`libs/runtime/protocol`](../../../../../libs/runtime/protocol/AGENTS.md)
- [`libs/runtime/run`](../../../../../libs/runtime/run/AGENTS.md)
- [`libs/runtime/telemetry`](../../../../../libs/runtime/telemetry/AGENTS.md)

Imported by:

- [`apps/runtime/src/worker`](../AGENTS.md)
- [`apps/runtime/src/worker/commands`](../commands/AGENTS.md)
- [`apps/runtime/src/worker/dbos`](../dbos/AGENTS.md)
- [`apps/runtime/src/worker/env-session`](../env-session/AGENTS.md)
- [`apps/runtime/src/worker/intent`](../intent/AGENTS.md)
- [`apps/runtime/src/worker/preview`](../preview/AGENTS.md)
- [`apps/runtime/src/worker/run`](../run/AGENTS.md)
- [`apps/runtime/src/worker/sandbox`](../sandbox/AGENTS.md)
- [`apps/runtime/src/worker/setup`](../setup/AGENTS.md)
- [`apps/runtime/src/worker/suite`](../suite/AGENTS.md)

<!-- module-map:end -->
