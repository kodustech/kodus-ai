# libs/runtime/api/infrastructure

The adapters of the product's Runtime API: readers of the Runtime Postgres, TypeORM stores of the product's own Runtime tables, the Git, BYOK, OpenBao and worker clients, the config loaders, and the inbound drivers (queue consumer, crons, guard, body parsers). Infrastructure layer, bound to the ports of `../domain/` in `../runtime-api.module.ts`; it runs in the product API and the product worker. The A2A transport is in `a2a/` ([its AGENTS.md](a2a/AGENTS.md)).

## Owns
- Runtime Postgres reads: `runtime-read-db.ts` `RuntimeReadDb` (one pool, `API_RUNTIME_DATABASE_READ_URL` only, every query in `BEGIN READ ONLY`, 503 without the URL) and the readers that take it as `SqlQuery`: `pg-runtime-readers.ts` (`ReadOnlyRunProjectionStore`, setups, lessons, build-state evictions, environments), `pg-runtime-*.reader.ts` (cells and cell tokens, claim and machine usage, egress, health, preview audit, run stream, usage report), `pg-pull-request-runs.reader.ts`, `pg-pull-request-sessions.reader.ts`, `pg-external-stop.reader.ts`, `pg-kept-check-results.reader.ts` (each Run's kept-check outcomes and the metric).
- The e2e suite's tables: `pg-suite.reader.ts` `PgSuiteReader` (`runtime_suite_runs`, `_shards`, `_results`, `_baselines`, `_shadows`, `_selection_state`: a run with its plan and results, an environment's selection state, last baseline and last miss, and the month's usage by kind with the savings measured from shadow pairs; the usage reads go on `db.reports`). All of them are granted whole in `scripts/runtime/runtime-reader-grants.sql`, `off_by`, `first_pass_ms` and `rerun_ms` included. The environment's `suite_ci` column is a product column (migration `AddRuntimeEnvironmentSuiteCi`).
- The org purge's product half: `typeorm-runtime-organization-purge.store.ts` (every product row of an org; the table list fails its integration spec when a Runtime table with `organization_id` is missing) and `organization-deleted-purge.listener.ts` (runs the purge when `OrganizationService.deleteOne` emits `organization.deleted`, a few tries, never throwing into the deletion).
- Product tables (TypeORM): entities in `runtime-product.models.ts`, `runtime-product-state.models.ts`, `runtime-external-finding.models.ts`; stores in `typeorm-runtime-product.stores.ts` (environments, repositories, settings, finding feedback and intent), `typeorm-llm-budget.store.ts` (counters and reservations under a per-org lock), `typeorm-setup-calls.store.ts`, `typeorm-model-turn-receipts.store.ts`, `typeorm-env-audit.store.ts`, `typeorm-runtime-secrets.store.ts`, `typeorm-reconciled-heads.store.ts`, `typeorm-push-setups.store.ts` (`runtime_push_setups`: the pending commit and today's count per environment, one atomic claim), `typeorm-external-findings.store.ts`, `typeorm-kept-checks.store.ts` (`runtime_kept_checks`, one active check per probe key), over `typeorm-sql.ts` `TypeOrmSql`.
- External systems: `code-management-git.adapter.ts` `CodeManagementRuntimeGitAdapter` (facts, a diff bounded with `truncated`, membership), `repo-token-issuer.adapter.ts` (`CodeManagementRepoTokenIssuer`: the one-repo token, or a source ticket for a PAT org, never the PAT; `CodeManagementSourceTarballAdapter`: the commit tarball with the org's credential, and `authorize`, the same checks and the connection's API host without calling GitHub), `membership-pull-request.gate.ts`, `dev-stub-git.adapter.ts` (dev only); `byok-runtime-llm.provider.ts`, `byok-model-turn.provider.ts`; `openbao-secret-vault.adapter.ts` (write-only role); `http-env-session.client.ts` (the worker's signed listener); `telemetry-llm-spend.reader.ts` (usage spans); `local-git-repo.reader.ts`.
- Config: `runtime-api.config.ts` `loadRuntimeApiConfig`, `runtime-cron-schedules.ts`.
- Inbound: `runtime-trigger.consumer.ts`, the crons (`runtime-pool-scheduler`, `runtime-template-setups` asks every 20 seconds for the setups the fleet's template builds wait for, `runtime-pr-session-sweep`, `runtime-product-retention`, `runtime-webhook-reconciler`, `runtime-push-setup` drains what a push held back while a setup ran; `API_RUNTIME_CRON_PUSH_SETUP_DRAIN`), `runtime-reader.guard.ts` `RuntimeReaderAuthGuard` (JWT or team key), `worker-rpc-body-parser.ts`.

## Does not own
- Runtime-owned stores and the shared Postgres helpers: `libs/runtime/run/adapters` (`PgSql`, `DocumentTable`, `PgRunStreamStore`). The product tables' schema: the migrations in `apps/api`.

## Rules and limits
- Never a write to the Runtime database; product tables are the only ones written here.
- The process environment is read only by `runtime-api.config.ts`, `runtime-cron-schedules.ts` and the module-build loaders of `openbao-secret-vault.adapter.ts`, `http-env-session.client.ts` and `dev-stub-git.adapter.ts` (`apps/runtime/src/shared/config-boundary.spec.ts`); [`AGENTS.md`](../../AGENTS.md) names only the first two.
- A platform error message is never logged or returned; an unknown answer from the platform denies.
- [`AGENTS.md`](../../AGENTS.md) says an adapter never imports `application/`. Here the crons and the consumer drive use cases (expected for inbound adapters), but `pg-pull-request-sessions.reader.ts` implements a port declared in a use case, `local-git-repo.reader.ts` imports `RepoReader` from `application/recipe-author`, `runtime-reader.guard.ts` imports `RuntimePrincipal` from `application/`, and `pg-runtime-health.reader.ts` declares its own port and token.

## Where new code goes
- A Runtime read: a `pg-runtime-*.reader.ts` taking `RuntimeReadDb`, org-filtered in SQL, with an index and a limit, and its grant in `scripts/runtime/runtime-reader-grants.sql`.
- A product table: its entity, a migration, a store over `TypeOrmSql`, and retention in `runtime-product-retention.cron.ts` if rows expire.

## Tests
- `API_NODE_ENV=test npx jest libs/runtime/api` (unit). Readers and stores: `*.integration.spec.ts` in `../__tests__/` with `RUNTIME_IT_DATABASE_URL`.

<!-- module-map:start (generated by scripts/runtime/module-docs.mjs; do not edit) -->

## Module map

Files (69, tests apart): `byok-model-turn.provider.ts`, `byok-runtime-llm.provider.ts`, `code-management-git.adapter.ts`, `code-review-runtime-settings.reader.ts`, `dev-stub-git.adapter.ts`, `e2e-repair.adapters.ts`, `http-env-session.client.ts`, `http-evidence-object.reader.ts`, `linked-tasks.adapter.ts`, `local-git-repo.reader.ts`, `membership-pull-request.gate.ts`, `merge-unavailable-check.ts`, `openbao-secret-vault.adapter.ts`, `org-day-default.ts`, `organization-deleted-purge.listener.ts`, `pg-e2e-repair.reader.ts`, `pg-external-stop.reader.ts`, `pg-kept-check-results.reader.ts`, `pg-login-scripts.reader.ts`, `pg-pull-request-runs.reader.ts`, `pg-pull-request-sessions.reader.ts`, `pg-runtime-cell.reader.ts`, `pg-runtime-claim-usage.reader.ts`, `pg-runtime-egress.reader.ts`, `pg-runtime-health.reader.ts`, `pg-runtime-machine-usage.reader.ts`, `pg-runtime-preview-audit.reader.ts`, `pg-runtime-readers.ts`, `pg-runtime-run-stream.reader.ts`, `pg-runtime-speed.reader.ts`, `pg-runtime-usage-report.reader.ts`, `pg-suite-baseline.reader.ts`, `pg-suite-flows.store.ts`, `pg-suite-shadow.reader.ts`, `pg-suite.reader.ts`, `pg-template-setup.reader.ts`, `release-track-runtime-release.gate.ts`, `repo-token-issuer.adapter.ts`, `runtime-api.config.ts`, `runtime-cli-auth.guard.ts`, … and 29 more

Imports these Runtime modules:

- [`libs/runtime-publish`](../../../runtime-publish/AGENTS.md)
- [`libs/runtime-publish/application`](../../../runtime-publish/application/AGENTS.md)
- [`libs/runtime-publish/domain`](../../../runtime-publish/domain/AGENTS.md)
- [`libs/runtime-publish/infrastructure`](../../../runtime-publish/infrastructure/AGENTS.md)
- [`libs/runtime/api/application`](../application/AGENTS.md)
- [`libs/runtime/api/application/e2e-repair`](../application/e2e-repair/AGENTS.md)
- [`libs/runtime/api/application/recipe-author`](../application/recipe-author/AGENTS.md)
- [`libs/runtime/api/application/use-cases`](../application/use-cases/AGENTS.md)
- [`libs/runtime/api/domain`](../domain/AGENTS.md)
- [`libs/runtime/blockers`](../../blockers/AGENTS.md)
- [`libs/runtime/contracts`](../../contracts/AGENTS.md)
- [`libs/runtime/contracts/views`](../../contracts/views/AGENTS.md)
- [`libs/runtime/environment`](../../environment/AGENTS.md)
- [`libs/runtime/fleet`](../../fleet/AGENTS.md)
- [`libs/runtime/health`](../../health/AGENTS.md)
- [`libs/runtime/placement`](../../placement/AGENTS.md)
- [`libs/runtime/protocol`](../../protocol/AGENTS.md)
- [`libs/runtime/run`](../../run/AGENTS.md)
- [`libs/runtime/run/adapters`](../../run/adapters/AGENTS.md)

Imported by:

- [`libs/runtime-publish`](../../../runtime-publish/AGENTS.md)
- [`libs/runtime-publish/infrastructure`](../../../runtime-publish/infrastructure/AGENTS.md)
- [`libs/runtime/api`](../AGENTS.md)
- [`libs/runtime/api/application/use-cases`](../application/use-cases/AGENTS.md)

<!-- module-map:end -->
