# libs/runtime/api/application/use-cases

One use case per route of the product's Runtime API, in the application layer. A controller in `apps/api/src/controllers/runtime/` imports its use case by path and calls one method; the PR trigger and the session sweep are also called by the product worker's consumer and crons. Each use case checks access, reads through ports, and writes product tables or an outbox command; none writes Runtime state.

## Owns
By area (files named without `.use-case(s).ts`):
- **environment template retry**: `retry-environment-template` (POST `/runtime/environments/:id/template/retry`, owner/admin like setup; the environment must be the caller's org's, else 404; sends `runtime.environment.template_retry_requested`, the Runtime releases the stopped template). The view's `templateRetry` (from `RuntimeTemplateReader.stoppedFor`) is what the screen shows.
- **e2e suite**: `suite.use-cases.ts` (`GetRuntimeRunSuiteUseCase` the Run page's tab, any reader of the org; `RetryRuntimeRunSuiteUseCase` "Re-run failed", gated like "Run again"; `GetRuntimeRunSuiteArtifactUseCase` a 5-minute URL for a file the suite run stored, the key found server side; `GetRuntimeEnvironmentSuiteUseCase` Settings; `ResumeSuiteSelectionUseCase` Manage on the environment). Settings go through `update-environment-settings` (`suiteCi` is the product's column, `suiteSelection` is a command to the Runtime).
- **Runs**: `get-run` (with `probeRequestsOf`, stuck state from `libs/runtime/health`), `list-runs`, `read-run-stream`, `get-run-evidence` (URLs of at most 5 minutes), `get-run-reproduction`, `run-again`, `approve-fork-run`, `finding-feedback`, `finding-intent` (a learning mark; never changes the Run or the PR), `kept-checks` (keep a regression's recorded probe, list, remove; docs/runtime/kept-checks.md).
- **Pull requests**: `pull-request-trigger` (a PR event or `@kody runtime` comment becomes a Run or not, every fact from the Git API), `pull-request-runs` (a page of PRs in one read), `request-pull-request-run`, `pull-request-session-sweep` (the fallback for a lost PR close), `simulate` ("Try it").
- **Environments**: `environments.use-cases.ts` (re-exports, keeps the old path), `environment-view`, `environment-blockers`, `list-environments`, `get-environment`, `list-environment-blockers`, `create-environment`, `request-environment-setup`, `update-environment-settings` (pool size and machine size under the plan; a new machine size on an environment set up before starts the setup on it through `RequestEnvironmentSetupUseCase.startFor`, the setup route's request, and answers `machineSizeSetup`: `started`, `in_flight` when one is already on its way (`isSetupInFlight`, not doubled), `next_setup` when never set up, `not_started` when the request threw), `environment-repositories` (multi-repo membership), `apply-blocker-fix`, `propose-inferred-recipe`, `lessons`.
- **Entitlement**: `runtime-entitlement` (GET `/runtime/entitlement`, `{ enabled, released }`: `enabled` is the bound `RUNTIME_RELEASE_GATE` for the caller's org, released AND licensed; `released` is `RUNTIME_RELEASE_TRACK` alone. The web shows the Runtime on `enabled`, locked on `released` alone, hides it otherwise. Not behind `RuntimeReleaseGuard`, so `false` instead of 404; no org or a gate that throws is `false`).
- **Egress**: `approve-egress`, `egress-access` (revoke, the org list and settings).
- **Settings and reports**: `settings` (mode, rules, who can ask, machine minutes), `runtime-health`, `usage-report` (and its CSV), `preview-settings`.
- **Org operations**: `stop-runtime` (stop and clear), `cells` (registration tokens, cells, revoke), `secrets` (OpenBao values, write-only), `purge-organization` (every Runtime datum of one org: its secrets, its product rows, then the worker's command; [architecture.md](../../../../../docs/runtime/architecture.md) "Data lifecycle"), `env-audit`, `set-team-key-repositories`.
- **Previews**: `previews` `RuntimePreviewsService` (access and single-use grants; the worker owns the records).
- **Worker routes** (`/internal/runtime/*`, a Run or setup token, never a user): `llm-gateway`, `model-turn-gateway` (canary check on every prompt), `test-planner`, `planner-source`, `recipe-author`, `setup-repo-tokens`.

## Does not own
- Response shapes: `libs/runtime/contracts/views/` (re-exported from the old paths here). Shared services: `../`. Rules and ports: `../../domain/`.
- Authentication of the route: the controller's guards (`RuntimeReaderAuthGuard`, the oncall guard, `PolicyGuard`); the use case still checks the object.

## Rules and limits
- Object-level checks on every route: load the object, then org, team and repo; another tenant's object answers 404 (`RuntimeRunAccessService`, `AuthorizationService`).
- A decision that changes Runtime state is a command through the outbox (`runtimeCommandOutboxMessage`), never a write to a Runtime table.
- Worker routes accept only their token (`runtimeWorkerScope`, `verifyRunToken`, `openSetupToken`) and recheck the live Run, its org and attempt on every call; a setup call asked again returns its receipt instead of running twice.
- `runtime-health.use-case.ts` takes its port (`RUNTIME_HEALTH_READER`) from `infrastructure/pg-runtime-health.reader.ts`, and `pull-request-session-sweep.use-case.ts` declares `PullRequestSessionsReader` itself; ports belong in `../../domain/`.

## Where new code goes
- A new route: a file here, listed in `../../runtime-api.module.ts` `useCases`, its controller method, its view in `contracts/views/` if it answers one, its spec in `../../__tests__/`.

## Tests
- `API_NODE_ENV=test npx jest libs/runtime/api/__tests__` (unit, with `fixtures.ts` and the real RBAC); `apps/api/src/controllers/runtime/__tests__/runtime.controllers.spec.ts` for the routes.

<!-- module-map:start (generated by scripts/runtime/module-docs.mjs; do not edit) -->

## Module map

Files (59, tests apart): `apply-blocker-fix.use-case.ts`, `approve-egress.use-case.ts`, `approve-fork-run.use-case.ts`, `cells.use-cases.ts`, `create-environment.use-case.ts`, `egress-access.use-cases.ts`, `env-audit.use-case.ts`, `environment-blockers.ts`, `environment-configuration.use-case.ts`, `environment-repositories.use-cases.ts`, `environment-view.ts`, `environments.use-cases.ts`, `finding-feedback.use-case.ts`, `finding-intent.use-case.ts`, `get-environment.use-case.ts`, `get-run-evidence.use-case.ts`, `get-run-reproduction.use-case.ts`, `get-run.use-case.ts`, `kept-checks.use-cases.ts`, `lessons.use-cases.ts`, `list-environment-blockers.use-case.ts`, `list-environment-statuses.use-case.ts`, `list-environments.use-case.ts`, `list-runs.use-case.ts`, `llm-gateway.use-case.ts`, `model-turn-gateway.use-case.ts`, `planner-source.use-case.ts`, `preview-settings.use-cases.ts`, `previews.use-cases.ts`, `propose-inferred-recipe.use-case.ts`, `public-evidence-image.use-case.ts`, `pull-request-runs.use-case.ts`, `pull-request-session-sweep.use-case.ts`, `pull-request-trigger.use-case.ts`, `purge-organization.use-case.ts`, `read-run-stream.use-case.ts`, `recipe-author.use-case.ts`, `request-environment-setup.use-case.ts`, `request-pull-request-run.use-case.ts`, `retry-environment-template.use-case.ts`, … and 19 more

Imports these Runtime modules:

- [`libs/runtime-publish/application`](../../../../runtime-publish/application/AGENTS.md)
- [`libs/runtime-publish/domain`](../../../../runtime-publish/domain/AGENTS.md)
- [`libs/runtime/api/application`](../AGENTS.md)
- [`libs/runtime/api/application/recipe-author`](../recipe-author/AGENTS.md)
- [`libs/runtime/api/domain`](../../domain/AGENTS.md)
- [`libs/runtime/api/infrastructure`](../../infrastructure/AGENTS.md)
- [`libs/runtime/blockers`](../../../blockers/AGENTS.md)
- [`libs/runtime/canary`](../../../canary/AGENTS.md)
- [`libs/runtime/contracts`](../../../contracts/AGENTS.md)
- [`libs/runtime/contracts/views`](../../../contracts/views/AGENTS.md)
- [`libs/runtime/environment`](../../../environment/AGENTS.md)
- [`libs/runtime/gate`](../../../gate/AGENTS.md)
- [`libs/runtime/health`](../../../health/AGENTS.md)
- [`libs/runtime/planner`](../../../planner/AGENTS.md)
- [`libs/runtime/probe`](../../../probe/AGENTS.md)
- [`libs/runtime/protocol`](../../../protocol/AGENTS.md)
- [`libs/runtime/redaction`](../../../redaction/AGENTS.md)
- [`libs/runtime/run`](../../../run/AGENTS.md)
- [`libs/runtime/suite`](../../../suite/AGENTS.md)

Imported by:

- [`libs/runtime/api`](../../AGENTS.md)
- [`libs/runtime/api/application`](../AGENTS.md)
- [`libs/runtime/api/infrastructure`](../../infrastructure/AGENTS.md)

<!-- module-map:end -->
