# Kody Runtime pilot runbook

> Status (checked against code, `kr-ag-pilot` branch, 2026-12-01): implemented as a checklist; nothing here was run live by this doc's author. Line cites are to this tree. The pilot runs on the dev control plane ([dev-boat.md](dev-boat.md)): hub, worker and fleet on a runo-hosted VM, customer code only on boat cells. "Production checklist" (section 6) is for a later, separate stack.

## 1. Pilot settings (decided)

| Setting | Value | Where |
| --- | --- | --- |
| Control plane | the existing dev stack (hub, worker, fleet, API, product worker) | [dev-boat.md](dev-boat.md) |
| Customer code | boat cells only, never an AWS cell | pool file rendered from `scripts/runtime/dev-boat/boat-dev.yaml.tmpl` |
| Per-PR LLM budget | 2,000,000 tokens | `RUNTIME_LLM_MAX_TOKENS_PER_PR` (default 600,000, `libs/runtime/api/infrastructure/runtime-api.config.ts:74`) |
| Per-Run / per-org-day LLM budget | unchanged: 200,000 / 5,000,000 | same file `:73`, `:75` |
| Partly tested check | `neutral` for each pilot org | section 2.3 |

Setting the per-PR budget: it is read by the API process (`runtime-api.config.ts:74`, `int(env.RUNTIME_LLM_MAX_TOKENS_PER_PR, 600_000)`). `docker-compose.dev.yml` does not pass it today: add `- RUNTIME_LLM_MAX_TOKENS_PER_PR=2000000` to the `kodus-api` environment block (`docker-compose.dev.yml:96`, next to `RUNTIME_RUN_TOKEN_SECRET` at `:182`) or to the rendered `~/fleet/compose.web-origin.yml`, then recreate that service. A restart is needed (the value is read at boot). Never restart `kodus_api`, `kodus_worker`, `kodus_runtime_hub`, `kodus_runtime_worker` or `kodus_runtime_fleet` while a Run is live or a template is building: check first (section 5, first query: no row with `state` not terminal; `runtime.runtime_env_templates` has no `state='building'`). `scripts/runtime/dev-boat-up.sh:199-202` restarts all of them, so do not rerun it during the pilot either.

## 2. Enable an org

### 2.1 Release track

The gate is the org's stored track alone: `alpha` sees Kody Runtime, `beta` and `stable` get 404 on every Runtime route (`libs/feature-gate/domain/kody-runtime-release.ts:8,16`, `libs/runtime/api/infrastructure/release-track-runtime-release.gate.ts:58`, `apps/api/src/controllers/runtime/runtime-release.guard.ts:22-27`). It fails closed (no org, unreadable or unknown track is off).

Column: `organizations.release_track`, enum `organizations_release_track_enum` (`stable`, `beta`, `alpha`), default `beta` (`libs/core/infrastructure/database/typeorm/migrations/2026050600000-addOrganizationReleaseTrack.ts:32,38`). Run on the product database (`kodus_db`), with the org's uuid from the operator:

```sql
UPDATE organizations SET release_track = 'alpha' WHERE id = '<org uuid>';
-- revert
UPDATE organizations SET release_track = 'beta'  WHERE id = '<org uuid>';
```

The same statement is what `dev-boat-up.sh` runs (`scripts/runtime/dev-boat-up.sh:214`). Revert to `beta` (the default), not `stable`, unless the org was pinned to `stable` before. The change is read per request; a revert hides the routes but does not stop live Runs: stop the org first (section 3).

### 2.2 What the customer then does

1. Connects GitHub with the Kodus GitHub App. A personal access token is refused (skip `pat_connection`, `libs/runtime-publish/domain/render-skipped-trigger.ts:38`); a removed or unreachable App is `repository_unreachable` (`:37`). GitHub is the only provider (section 7).
2. Creates a Runtime environment containing the repository (otherwise `no_environment`, `:29`) and keeps "Run pull requests" on (`not_triggering`, `:30`). Needs Manage on every repository of the environment (`libs/runtime/api/application/use-cases/request-environment-setup.use-case.ts:35`).
3. Clicks Set up: `POST runtime/environments/:id/setup` (`docs/runtime/environment-setup.md:41`). The worker boots the default branch, repairs the recipe, bakes (`run-path.md` S1-S4). Until the setup is `active` with an image a comment answers `environment_not_ready` (`render-skipped-trigger.ts:15-20`). A blocked setup is fixed on the environment's page.
4. Turns the repository's Kody Runtime on in its settings (otherwise `off`, `:27`; environment `environment_off`, `:28`).
5. Pushes to a PR or comments `@kody runtime`.

### 2.3 Per-org settings for the pilot

`PATCH /runtime/settings`, org admin (`apps/api/src/controllers/runtime/runtime-settings.controller.ts:135-136`, use case `libs/runtime/api/application/use-cases/settings.use-cases.ts:161`, valid values `libs/runtime/contracts/enums.ts:188`). Without it a partly tested Run concludes `action_required` and blocks branch protection (`docs/runtime/knobs.md:556`). Applies to the next Run; a Run already asked keeps its value (`settings.use-cases.ts:154-158`).

```json
{ "partlyTestedCheck": "neutral" }
```

Optional, same body, same route: `"tokenBudgetPerDay": <int>` lowers the org day budget below the deployment's 5,000,000 (`knobs.md:553`).

## 3. Stop switches

| Switch | How | Who | Effect |
| --- | --- | --- | --- |
| Org stop | `POST /runtime/stop` body `{"scope":"org"}`; reopen with `POST /runtime/stop/clear` same body (`apps/api/src/controllers/runtime/runtime-org-admin.controller.ts:89-103`) | org owner (`checkRole OWNER`) | Runtime cancels the org's Runs, denies new claims, destroys machines, revokes pending download tokens (`libs/runtime/api/application/use-cases/stop-runtime.use-case.ts:14-19`). Written to the outbox; the Runtime applies it asynchronously (202). |
| Global stop | `POST /internal/runtime/ops/stop`, `/stop/clear` (`apps/api/src/controllers/runtime/runtime-ops.controller.ts:21,30,37`) | only user ids in `RUNTIME_ONCALL_USER_IDS` (`runtime-api.config.ts:88`) who are also owners; everyone else gets 404 (`runtime-oncall.guard.ts:18-22`); `stop-runtime.use-case.ts:37-39` repeats the check | Same effect for every org. |
| Cell revoke (org) | `POST /runtime/cells/:id/revoke`, body `{"reason":"..."}` (`runtime-org-admin.controller.ts:134-139`) | org owner; only the org's own cells | Revokes the cell certificate path. A Kodus-managed cell is 404 here (`cells.use-cases.ts:205-210`). |
| Cell revoke (managed) | `POST /internal/runtime/ops/cells/:id/revoke` (`runtime-ops.controller.ts:44`) | on-call | Managed cells only. |
| `RUNTIME_ENABLED=false` | env on API and product worker, then restart (`libs/runtime-publish/runtime-feature.ts:10-15`) | operator | No consumers, no outbox rows, crons idle (`runtime-pr-session-sweep.cron.ts:26`); the A2A route 404s (`runtime-a2a.controller.ts:35`). Does not cancel Runs already in the runtime-worker. Unset follows `RUNTIME_RUN_TOKEN_SECRET`. |
| Hide from one org | section 2.1 revert | DB operator | 404 on routes only; the stop above is what cancels. |

Order for an incident: org stop, check `runtime_runs` terminal, then the revert or the flag.

## 4. Limits that bite

| Limit | Default | Raise with | Process | Hits as |
| --- | --- | --- | --- | --- |
| LLM tokens per PR | 600,000 (pilot: 2,000,000) | `RUNTIME_LLM_MAX_TOKENS_PER_PR` (`runtime-api.config.ts:74`) | API | Run `errored`, `scope pull_request`; does not reset by itself (`run-path.md` terminal-state table) |
| LLM tokens per org per day | 5,000,000 | `RUNTIME_LLM_MAX_TOKENS_PER_ORG_DAY` (`:75`); org can lower via `tokenBudgetPerDay` | API | `scope org_day`; resets 00:00 UTC |
| LLM tokens per Run | 200,000 | `RUNTIME_LLM_MAX_TOKENS_PER_RUN` or `RUNTIME_MAX_TOKENS_PER_RUN` (`:73`, `apps/runtime/src/shared/config.ts:350`) | API, hub, worker | `scope run` |
| LLM tokens per setup | 1,600,000 | `RUNTIME_LLM_MAX_TOKENS_PER_SETUP` (`:78`) | API | recipe author stops |
| Manual Runs per PR per 24 h (`@kody runtime`, Run again, Run on this PR) | 10 | none: constant `COMMENT_RUNS_PER_PULL_REQUEST_PER_DAY` (`libs/runtime/api/domain/trigger-rules.ts:173`), code change | product worker | skip `comment_runs_per_day_reached` |
| Org concurrency | 2 | `RUNTIME_ORG_CONCURRENCY` (`config.ts:342`) | worker | Runs queue |
| Global concurrency | 20 | `RUNTIME_GLOBAL_CONCURRENCY` (`:343`); worker replica `RUNTIME_WORKER_CONCURRENCY` (default min(10, global)) | worker | Runs queue |
| Shared claims per org | 8 | `RUNTIME_ORG_SHARED_CLAIM_CAP` (`:344`) | hub, worker | `org_capacity` wait |
| Machine minutes per org per UTC day | 10,000 | `RUNTIME_MACHINE_MINUTES_PER_ORG_DAY` (`:345`; 0 = unlimited, counted) | hub | claims refused `machine_minutes_exhausted`; org can lower via `PATCH /runtime/settings/machine-minutes` |
| Queue wait | 30 min | `RUNTIME_QUEUE_TIMEOUT_MS` (5 min to 4 h, `:481`) | worker | Run state `timed_out` "N min in the queue"; the PR check is `neutral`, "No capacity to run in time" (nothing ran, not the PR's fault) |
| Capacity wait | 30 min | `RUNTIME_CAPACITY_WAIT_MAX_MS` (0 to 30 min, `:523`; the upper bound is the default, so it cannot be raised) | worker | Run state `timed_out` with `no_capacity`; the PR check is `neutral`, "No capacity to run in time" |
| Run timeout (boot plus probes) | 45 min | none: constant `RUN_TIMEOUT_MS` (`apps/runtime/src/worker/run/run-orchestrator.ts:117`) | worker | `timed_out` "45 min"; the PR check is `timed_out`, "Timed out" (a Run swept while still waiting for room reads as the capacity timeout above) |
| Fork approval window | set when the fork Run is admitted | none | worker | Run state `timed_out` "fork approval expired"; the PR check is `neutral`, "Approval expired" (nothing ran) |
| Boot wait | 15 / 30 / 74 min by consumer | none: constants `READY_TIMEOUT_MINUTES`, `PR_BUILD_READY_TIMEOUT_MINUTES` (`libs/runtime/environment/environment-runtime.ts:472,491`) | hub | `boot_timeout` |
| Setups per environment per UTC day (push-triggered) | 12 | `RUNTIME_PUSH_SETUP_DAILY_LIMIT` (`runtime-api.config.ts:32`) | API | templates go stale |

Restart rules of section 1 apply to every row.

## 5. Investigate a failed pilot Run

1. Trace: `ssh <vm> 'bash -s' -- <run-id-prefix|latest> [--logs] < scripts/runtime/run-trace.sh` (`scripts/runtime/run-trace.sh:1-10`). Read-only; it needs the `db_postgres` container of the dev stack (`:16`) and ends with the first milestone the Run did not reach. Run ids and org ids stay on the VM; do not paste them into tickets.
2. By hand (`run-path.md` section 4, "First query for any Run"): `runtime_runs` (state, verdict_state, `report->>'reason'`, `report->'bootFailure'`, `report->'capacityWait'`), `runtime_run_events` ordered by `seq`, `runtime_claims` (state, reason), `runtime_claim_blockers` (side, kind, signature).
3. Map `report->>'reason'` with the "Terminal states and their reasons" table in `run-path.md` section 4 (queue, no_capacity, LLM budget, `could_not_boot`, `partly_tested`, `regression`, `halted`).
4. Logs: runtime-worker by `runId`: `run.enqueued`, `run.phase`, `run.finished`, `run.plan.retried`, `run.cold_base.unanswered`; hub by `claimId`: `claim.*`, `step.*`, `claim.acquire.unanswered`, `claim.reconciled_release`, `claim.missing_on_cell`; product worker: `Runtime trigger: enqueued` / `skipped` with `metadata.reason`; API: `LLM budget refused a call`; webhook: `Failed to record the pull request event for Kody Runtime`; release gate: `Kody Runtime release track unreadable` (`release-track-runtime-release.gate.ts:67`).
5. No Run at all: read the reply on the PR (the skip lines of `render-skipped-trigger.ts:26-55`; some skips are silent on purpose, `:43-54`), then the outbox row `workflow.jobs.created.RUNTIME_TRIGGER` and the trigger log.
6. A setup that never finished: `runtime.runtime_environment_setups` (`state`, `record`) and `environment_setup.enqueued` in the worker log (`run-path.md` S1-S3).

## 6. Production checklist (later, separate stack)

Not needed for the dev-stack pilot. Fail closed means the process refuses to start (or the route refuses); silent means it starts and a core path gets worse. Source: `docs/runtime/knobs.md` "Defaults that bite" and `apps/runtime/src/shared/config.ts`.

Fails closed (production image, `RUNTIME_PRODUCTION_IMAGE=1`):

- `RUNTIME_SECRET_SEAL_KEY` set and not the dev key (hub `config.ts:465-472`; fleet `:599-601`).
- `RUNTIME_RELEASE_VERSION` (worker `:456-457`, fleet `:593`), `RUNTIME_EXECUTOR_ID` unique per worker replica (`:443`), `RUNTIME_FLEET_INSTALLATION` and `RUNTIME_FLEET_HUB_PUBLIC_URL` https (fleet `:606-607`).
- TLS set on a TLS hub: `RUNTIME_TLS_WORKER_CA`, non-empty `RUNTIME_WORKER_ALLOWED_CNS` (`:280-293`); fleet needs `RUNTIME_TLS_CA` plus the worker client certificate (`:614`); fleet and worker CNs must not overlap (`:356`).
- `RUNTIME_RUN_TOKEN_SECRET` and `RUNTIME_EVIDENCE_SIGNING_SECRET` not the dev values (`runtime-api.config.ts:60-61`, `config.ts:475`).
- Dev switches refused: `RUNTIME_TEST_ONLY_PLAINTEXT`, `RUNTIME_DEV_ALLOW_INSECURE_CELLS`, `RUNTIME_ENV_DRIVER=fake`, `RUNTIME_FLEET_FAKE_PROVIDER` (`:285-287`, `:609`).
- `RUNTIME_PLANNER_HOST=worker` needs `RUNTIME_LLM_GATEWAY_URL` (`:459-461`).
- Cell flags that fail fast: `-driver`, `-gvisor-holder-image`, digests instead of tags, `-local-ca` with `-egress-control` (`knobs.md` line after the defaults table).

Fails closed by absence (the feature is off, not the process):

- `RUNTIME_RUN_TOKEN_SECRET` unset and `RUNTIME_ENABLED` unset: no Runtime in the product (`runtime-feature.ts:10-15`).
- `RUNTIME_ISOLATION_MINIMUM` is `kernel` in the image: cells below it are never placed, claims end `no_capacity` (`config.ts:482`).
- Org release track not `alpha`: 404 (section 2.1).
- `RUNTIME_FLEET_ALLOWED_CNS` empty: fleet routes refuse everyone (`knobs.md` row 20).

Silently degrades (starts, works worse; `knobs.md` rows):

- `RUNTIME_LLM_GATEWAY_URL` unset: recorded responses, not a real LLM (row 11).
- `RUNTIME_DATABASE_READ_URL` unset: cell reader 503, egress reader reads nothing (row 14; `runtime-api.config.ts:105`).
- `RUNTIME_WEBHOOK_RECONCILER_ENABLED` unset: a lost PR webhook stays lost (row 17).
- `RUNTIME_EVIDENCE_STORE=file` with more than one worker replica (row 18).
- `OTEL_EXPORTER_OTLP_ENDPOINT` unset, cell `-metrics-addr` loopback (row 19).
- Cell `-gvisor-build-state` false, `-gvisor-build-state-views-dir` empty, `-cell-ca-cert` empty, upstream DNS defaulting to the AWS VPC resolver, mirror flags empty, `-gvisor-mem-limit` 4g, sandbox and browser images empty (rows 1-3, 6-10).
- Pool without `imageStore`, hub without `RUNTIME_IMAGE_STORE_SIGNING_KEY`: no shared PR image (row 4); boat pool without `boat.base` (row 5); `RUNTIME_BOAT_API_KEY` unset (row 20).
- Concurrency defaults (2 per org, 20 global, row 12).

## 7. Known limits to tell the pilot customer

- GitHub only. `@kody runtime` is recognized only in the GitHub webhook handler (`run-path.md` section 5); setup resolves the default branch from GitHub only (`environment-setup.md:47`). GitLab, Bitbucket, Azure Repos and Forgejo do nothing. A PAT connection does not work (section 2.2).
- A partly tested PR gets the check conclusion the org chose: `neutral` for the pilot (section 2.3); the default would be `action_required`. The PR comment still says what was not tested.
- Partly tested is normal, not a failure: probes that reached no path, a boot the PR cannot be blamed for, an exercised-lines share under the threshold (default 50, `knobs.md:553`) (`run-path.md` terminal-state table).
- The e2e suite stage: engine, queue, selection and publisher are built; per `run-path.md` section 3 the selection and re-runs (E2, E5) and the final suite check (E6) are unproven live, shard hosts are partial (E3, E4). Do not promise suite results in the pilot.
- A manual Run is limited to 10 per PR per day; a first Run after a setup or a stale template can take much longer than a warm one (build cache, `build-cache.md`).
- Fork PRs are skipped unless a maintainer allows them in the environment's settings (`render-skipped-trigger.ts:33`).
- Kody Runtime is alpha; routes 404 for orgs not on the alpha track.

## 8. Rollout order

The Run report the worker sends the product (`RuntimeRunReport`, `libs/runtime/run/run-report.ts`, a strict object inside `RuntimePublishRequested`, `libs/runtime/run/run-messages.ts:483`) gained `budgetCause`, `providerQuota` (the organization's model provider ran out of quota; the same strict object, so the same order applies) and `timeoutCause` (and the `timeoutCause` value `approval_expired`). The consumer that validates it is the product worker, `PublishRuntimeRequestUseCase` (`libs/runtime-publish/application/publish-runtime-request.use-case.ts:167`, hosted by `apps/worker`): an older consumer refuses a message with an unknown field or enum value as `invalid_message`, and the Run's comment and check are never published. Deploy the consumer (`apps/worker`, which carries `libs/runtime-publish`) before, or together with, the Runtime worker that emits the new fields. The dev stack restarts all five services together, so it is safe there; a staged rollout (production later) must order it.
