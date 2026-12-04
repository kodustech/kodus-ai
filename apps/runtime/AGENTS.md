# apps/runtime: rules for changing it

Read `README.md` first for how the hub and the worker fit together.

Each module (a directory with source files) has its own `AGENTS.md`: what it owns, what it does not, its rules, where new code goes, and a generated map of what it imports and what imports it ([module-docs.md](../../docs/runtime/module-docs.md)). The system map, with where new code goes across the Runtime, is [architecture.md](../../docs/runtime/architecture.md). After adding, moving or re-importing a module, run `node scripts/runtime/module-docs.mjs --write`.

## Layering

- `src/shared/` is what both apps use, by concern: `admission/` (the durable admission contract and stores, the per-PR fences, the Postgres side of a physical cell reservation), `evidence/` (evidence stores, S3 client), `persistence/` (locks, schema and migrations, command and preview stores, cell directory), `observability/` (logger, tracing, OTel), `identity/` (TLS identity, the internal auth guard); `config.ts`, `errors.ts` and `claim-id.ts` stay at its root. A new shared file goes into the folder of its concern, never loose at the root. It imports only `libs/*` and itself. Never `hub/` or `worker/`.
- `src/hub/` imports `shared/` and `libs/*`. Never `worker/`.
- `src/fleet/` (runtime-fleet, docs/runtime/host-providers.md) imports `shared/` and `libs/*`. Never `hub/` or `worker/`, and neither imports it. It reaches the hub only over `/internal/fleet/*` (`fleet/hub-fleet-client.ts`). It is the only process that holds a host provider; the worker records demand (`runtime_pool_demand`) and never calls a provider.
- `src/worker/` imports `shared/` and `libs/*`. Never `hub/`. It reaches the hub over HTTP (`worker/env/hub-environment-runtime.ts`) and finds cells through `CellDirectory` (`shared/persistence/cell-directory.ts`).
- `src/fake-cell/`, `src/testing/` and `src/e2e/` are test and dev code. Production code imports them only behind the dev-only fake driver (`fakeEnvironments` in `worker/runtime-worker.module.ts`), which the production image refuses. In-memory doubles live in a `testing.ts` next to their port (`hub/testing.ts`, `shared/persistence/testing.ts`, `worker/run/testing.ts` for the in-memory Run wiring, ...). Production code never imports a testing path and never declares a `class InMemory…` (`shared/testing-boundary.spec.ts`).
- Domain rules (protocol, gate, run state, sealed secrets, metrics names) belong in `libs/runtime`. Do not copy them here.
- Read the process environment only in `shared/config.ts` (the standard `OTEL_*` variables in `shared/observability/otel.ts` are the one exception). Add new settings to `RuntimeConfig` / `WorkerConfig` with validation, and to the README table.

## Claims

- Change a claim's state only with `transitionClaim(claimId, from, to, cause)` or `rebindClaim` (`hub/hub-store.ts`); in `ClaimService`, through `move`, which also counts and logs it. Name the states the claim may leave; act only when the call returns true. Never write `runtime_claims.state` any other way.
- A cause is a `ClaimReason` (a closed set: dashboards and alerts match on it) and, when the cell gave one, its own code as `detail`. A new way for a claim to move gets a new reason, never free text in the reason.
- The hub is the writer of `runtime_claims`. The worker only reads it (`worker/persistence/pg-run-claims.ts`) and releases through the hub (`HubClaimReleaser`). The one other write is the revocation transaction in `shared/persistence/pg-command-store.ts`.
- Keep the in-memory store (`InMemoryHubStore`, `hub/testing.ts`) in step with the Pg store. Every new store method gets the same semantics in both, plus a case in `hub/pg-hub-store.integration.spec.ts`.

## Tenant scope

- Every query or route that takes a claim, run or step id also takes `organizationId` and filters or checks by it. Internal claim routes take `ClaimRef` (`claimId`, `organizationId`, optional `runId`), and `ClaimService.scoped` checks them against the row.
- A mismatch is `ClaimScopeError`, mapped to 404. Never act on the claim first and check after.
- Claim ids derive from the org and the idempotency key (`claimIdFor`); keep the org in any new derived id.

## Secrets

- Workflow inputs and step outputs never hold a usable secret. Tokens enter sealed (`libs/runtime/run/sealed-secret.ts`). Open them with `SecretOpener` inside the one call that needs them, and never return, store or log the plain value.
- A new secret the worker needs is sealed by its producer and bound to the Run (or the setup key). Add the opening point to the README's sealed-tokens section.

## Workflow code (DBOS)

- Code in `runRuntimeRun`, `awaitForkApproval`, `finalizeStoppedRun` and `EnvironmentSetupService.run` must be deterministic.
  - Read clocks, random ids and I/O only inside a `step(...)`.
  - Derive step ids with `stableStepId`.
- Start steps that run concurrently in a fixed order (see `bootBoth`).
- A step must be safe to run twice: give events a key, give publications their `publishKey`, and make cell steps idempotent by stepId.
- Never make a broker handler wait for a workflow's result. Start it and return (`RunEngineService.stop`).
- Work that must run once per cluster takes a `DistributedLocks` lock (`shared/persistence/locks.ts`). It does not run on every replica.

## Protocol and schema

- Change hub ↔ cell messages in `libs/runtime/protocol` first; the Go cell implements the same schema. The hub may only send frames that `decodeFrame` accepts: claim-scoped types carry `claimId`, and replies carry `re`.
- Change the Runtime database only with a new entry in `RUNTIME_MIGRATIONS` (`shared/persistence/runtime-schema.ts`).

## Tests

- Every bug fix comes with a spec that fails without it.
- Prefer real frames (`fake-cell/hub-cell.contract.spec.ts`) and real Postgres (`*.integration.spec.ts`, opt-in with `RUNTIME_IT_DATABASE_URL`) over mocks of the stores.
- Run `npx tsc --noEmit -p apps/runtime/tsconfig.json` and `API_NODE_ENV=test npx jest apps/runtime` before a PR. Run the integration specs with `--runInBand` when touching the stores, the workflows or the hub listeners.

## Naming

- Name things for what they do: `ClaimService`, `StepDispatcher`, `reserveCell`, `findActiveClaim`, `HubEnvironmentClient`.
- Use one word per concept:
  - **cell**: the agent process.
  - **machine**: a VM in a cell.
  - **claim**: machines held for one side of a Run.
  - **lease**: a claim's renewable expiry; **hard expiry**: its absolute one.
  - **session**: a cell's connection to one hub replica.
- DI tokens are `Symbol`s next to the provider they name.

## Logs and metrics

- Log through `RuntimeLogger` or Nest's `Logger` with an object message: `{ msg: 'claim.ready', claimId, ... }`. `msg` is a dotted event name, and the fields are ids and numbers.
- Never log a token, a certificate, a key, a canary, request bodies, or command output.
- Metric labels come from closed sets (state, kind, outcome, consumer, org, cell). Never use a host, a URL, a stepId or free text as a label; put those in the event tables or the logs.
- A background failure (pin reload, stream append, disconnect) is logged and counted in `runtime.hub.background_error{op}`, never swallowed silently.

## Run the Runtime dev stack on agent37

One command on the VM: `scripts/runtime/dev-up.sh --public-host <ip-or-dns> [--org <uuid>] [--agent37-key-file <path>] [--cell-base <template>] [--image-store <endpoint>]` (templates in `scripts/runtime/dev-agent37/`, [docs/runtime/dev-agent37.md](../../docs/runtime/dev-agent37.md)). Try `--dry-run` first.

- Ask the human for: the agent37 key (a mode 600 file for `--agent37-key-file`, or have them export `AGENT37_API_KEY`), the VM's public host, and the org uuid (the script lists orgs when it is missing). The cell base is the agent37 template `kodus-cell-dev` by default, built by `scripts/runtime/dev-agent37/build-cell-base.sh`.
- Never print the key (no `cat ~/fleet/provider.env`, no `set -x`), never change a cloud firewall or security group (tell the human to open TCP 3410), and never edit `.runtime-certs/pools/agent37-dev.yaml` without running `runtime-fleet apply` (the script does; a restart does not).
- The Runtime needs a working LLM: `API_LLM_PROVIDER` + key in `.env`, or an org BYOK model with `--skip-llm-check`. The script restarts the hub, worker and fleet (mounted code). Runtime tables are in the `kodus_runtime` database.
- There is no image registry for now: the pool has no `imageStore` unless `--image-store` is given, and each host builds its own images.
- Verify: `docker logs kodus_runtime_hub 2>&1 | grep 'runtime-hub listening'`, and an agent37 row in `runtime.runtime_host_pools` whose `spec` holds the cell base (`CELL_BASE` at the top of the script).
- Do not run it against a shared dev VM someone else uses.
