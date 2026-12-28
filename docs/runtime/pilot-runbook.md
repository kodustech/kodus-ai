# Kody Runtime pilot runbook

> Status (checked against code, `kr-ag-pilot` branch, 2026-12-01): implemented as a checklist; nothing here was run live by this doc's author. Line cites are to this tree. The pilot runs on the dev control plane ([dev-agent37.md](dev-agent37.md)): hub, worker and fleet on a runo-hosted VM, customer code only on agent37 cells. "Production checklist" (section 6) is for a later, separate stack.

## 1. Pilot settings (decided)

| Setting | Value | Where |
| --- | --- | --- |
| Control plane | the existing dev stack (hub, worker, fleet, API, product worker) | [dev-agent37.md](dev-agent37.md) |
| Customer code | agent37 cells only, never an AWS cell | pool file rendered from `scripts/runtime/dev-agent37/agent37-dev.yaml.tmpl` |
| Per-PR LLM budget | 2,000,000 tokens | `API_RUNTIME_LLM_MAX_TOKENS_PER_PR` (default 600,000, `libs/runtime/api/infrastructure/runtime-api.config.ts:80`) |
| Per-Run / per-org-day LLM budget | unchanged: 200,000 / none unless the org or `API_RUNTIME_LLM_MAX_TOKENS_PER_ORG_DAY` sets one | same file `:73`, `:106` |
| Partly tested check | `neutral` for each pilot org | section 2.3 |

Setting the per-PR budget: it is read by the API process (`runtime-api.config.ts:80`, `int(env.API_RUNTIME_LLM_MAX_TOKENS_PER_PR, 600_000)`). `docker-compose.dev.yml` does not pass it today: add `- API_RUNTIME_LLM_MAX_TOKENS_PER_PR=2000000` to the `kodus-api` environment block (`docker-compose.dev.yml:96`, next to `API_RUNTIME_RUN_TOKEN_SECRET` at `:182`) or to the rendered `~/fleet/compose.web-origin.yml`, then recreate that service. A restart is needed (the value is read at boot). Never restart `kodus_api`, `kodus_worker`, `kodus_runtime_hub`, `kodus_runtime_worker` or `kodus_runtime_fleet` while a Run is live or a template is building: check first (section 5, first query: no row with `state` not terminal; `runtime.runtime_env_templates` has no `state='building'`). `scripts/runtime/dev-up.sh` restarts all of them, so do not rerun it during the pilot either.

## 2. Enable an org

### 2.1 Release track

The gate is the org's stored track AND its license ([licensing.md](licensing.md)): an org on `alpha` whose plan is Teams or Enterprise (or a trial) sees Kody Runtime; any other gets 404 on every Runtime route (`libs/feature-gate/domain/kody-runtime-release.ts`, `libs/runtime/api/infrastructure/release-track-runtime-release.gate.ts`, `libs/ee/runtime/licensed-runtime-release.gate.ts`, `apps/api/src/controllers/runtime/runtime-release.guard.ts`). It fails closed (no org, unreadable or unknown track, a plan without the Runtime is off). Set the track below, then the license (licensing.md, "Enabling an org").

Column: `organizations.release_track`, enum `organizations_release_track_enum` (`stable`, `beta`, `alpha`), default `beta` (`libs/core/infrastructure/database/typeorm/migrations/2026050600000-addOrganizationReleaseTrack.ts:32,38`). Run on the product database (`kodus_db`), with the org's uuid from the operator:

```sql
UPDATE organizations SET release_track = 'alpha' WHERE id = '<org uuid>';
-- revert
UPDATE organizations SET release_track = 'beta'  WHERE id = '<org uuid>';
```

The same statement is what `dev-up.sh` runs (`scripts/runtime/dev-up.sh`). Revert to `beta` (the default), not `stable`, unless the org was pinned to `stable` before. The change is read per request; a revert hides the routes but does not stop live Runs: stop the org first (section 3).

### 2.2 What the customer then does

1. Connects GitHub with the Kodus GitHub App or a personal access token. A PAT never leaves the product: the Runtime gets a source ticket (`libs/runtime/run/source-ticket.ts`), the worker authorizes it at `POST /internal/runtime/source-tarball/authorize` (the product answers the source scope: org, team, connection, API host and repository, without calling GitHub), redeems it at `POST /internal/runtime/source-tarball` with the org and repository it expects (another org or repository is 403 `source_mismatch`; the response carries the same scope in `x-kodus-source-scope`) and the cell downloads the commit's tarball from the hub. A removed or unreachable App is `repository_unreachable` (`libs/runtime-publish/domain/render-skipped-trigger.ts:37`). GitHub is the only provider (section 7).
2. Creates a Runtime environment containing the repository (otherwise `no_environment`, `:29`) and keeps "Run pull requests" on (`not_triggering`, `:30`). Needs Manage on every repository of the environment (`libs/runtime/api/application/use-cases/request-environment-setup.use-case.ts:35`).
3. Clicks Set up: `POST runtime/environments/:id/setup` (`docs/runtime/environment-setup.md:41`). The worker boots the default branch, repairs the recipe, bakes (`run-path.md` S1-S4). Until the setup is `active` with an image a comment answers `environment_not_ready` (`render-skipped-trigger.ts:15-20`). A blocked setup is fixed on the environment's page.
4. Turns the repository's Kody Runtime on in its settings (otherwise `off`, `:27`; environment `environment_off`, `:28`).
5. Pushes to a PR or comments `@kody runtime`.

### 2.3 Per-org settings for the pilot

`PATCH /runtime/settings`, org admin (`apps/api/src/controllers/runtime/runtime-settings.controller.ts:135-136`, use case `libs/runtime/api/application/use-cases/settings.use-cases.ts:161`, valid values `libs/runtime/contracts/enums.ts:188`). Without it a partly tested Run concludes `action_required` and blocks branch protection (`docs/runtime/knobs.md:556`). Applies to the next Run; a Run already asked keeps its value (`settings.use-cases.ts:154-158`).

```json
{ "partlyTestedCheck": "neutral" }
```

Optional, same body, same route: `"tokenBudgetPerDay": <int>` sets the org's day budget, applied exactly; `null` removes it, and then the org has no day limit unless the deployment sets `API_RUNTIME_LLM_MAX_TOKENS_PER_ORG_DAY` (`knobs.md`, `tokenBudgetPerDay`).

## 3. Stop switches

| Switch | How | Who | Effect |
| --- | --- | --- | --- |
| Org stop | `POST /runtime/stop` body `{"scope":"org"}`; reopen with `POST /runtime/stop/clear` same body (`apps/api/src/controllers/runtime/runtime-org-admin.controller.ts:89-103`) | org owner (`checkRole OWNER`) | Runtime cancels the org's Runs, denies new claims, destroys machines, revokes pending download tokens (`libs/runtime/api/application/use-cases/stop-runtime.use-case.ts:14-19`). Written to the outbox; the Runtime applies it asynchronously (202). |
| Global stop | `POST /internal/runtime/ops/stop`, `/stop/clear` (`apps/api/src/controllers/runtime/runtime-ops.controller.ts:21,30,37`) | only user ids in `API_RUNTIME_ONCALL_USER_IDS` (`runtime-api.config.ts:89`) who are also owners; everyone else gets 404 (`runtime-oncall.guard.ts:18-22`); `stop-runtime.use-case.ts:37-39` repeats the check | Same effect for every org. |
| Cell revoke (org) | `POST /runtime/cells/:id/revoke`, body `{"reason":"..."}` (`runtime-org-admin.controller.ts:134-139`) | org owner; only the org's own cells | Revokes the cell certificate path. A Kodus-managed cell is 404 here (`cells.use-cases.ts:205-210`). |
| Cell revoke (managed) | `POST /internal/runtime/ops/cells/:id/revoke` (`runtime-ops.controller.ts:44`) | on-call | Managed cells only. |
| `API_RUNTIME_ENABLED=false` | env on API and product worker, then restart (`libs/runtime-publish/runtime-feature.ts:10-15`) | operator | No consumers, no outbox rows, crons idle (`runtime-pr-session-sweep.cron.ts:26`); the A2A route 404s (`runtime-a2a.controller.ts:35`). Does not cancel Runs already in the runtime-worker. Unset follows `API_RUNTIME_RUN_TOKEN_SECRET`. |
| Hide from one org | section 2.1 revert | DB operator | 404 on routes only; the stop above is what cancels. |

Order for an incident: org stop, check `runtime_runs` terminal, then the revert or the flag.

## 4. Limits that bite

| Limit | Default | Raise with | Process | Hits as |
| --- | --- | --- | --- | --- |
| LLM tokens per PR | 600,000 (pilot: 2,000,000) | `API_RUNTIME_LLM_MAX_TOKENS_PER_PR` (`runtime-api.config.ts:80`) | API | Run `errored`, `scope pull_request`; does not reset by itself (`run-path.md` terminal-state table) |
| LLM tokens per org per day | none | one org via its `tokenBudgetPerDay`, applied exactly; every org with an empty one via `API_RUNTIME_LLM_MAX_TOKENS_PER_ORG_DAY` (`:106`) | API | `scope org_day`; resets 00:00 UTC |
| LLM tokens per Run | 200,000 | `API_RUNTIME_LLM_MAX_TOKENS_PER_RUN` or `API_RUNTIME_MAX_TOKENS_PER_RUN` on the API, `RUNTIME_MAX_TOKENS_PER_RUN` on the hub and worker (`:78`, `apps/runtime/src/shared/config.ts:350`) | API, hub, worker | `scope run` |
| LLM tokens per setup | 1,600,000 | `API_RUNTIME_LLM_MAX_TOKENS_PER_SETUP` (`:83`) | API | recipe author stops |
| Manual Runs per PR per 24 h (`@kody runtime`, Run again, Run on this PR) | 10 | none: constant `COMMENT_RUNS_PER_PULL_REQUEST_PER_DAY` (`libs/runtime/api/domain/trigger-rules.ts:173`), code change | product worker | skip `comment_runs_per_day_reached` |
| Org concurrency | 2 | `RUNTIME_ORG_CONCURRENCY` (`config.ts:342`) | worker | Runs queue |
| Global concurrency | 20 | `RUNTIME_GLOBAL_CONCURRENCY` (`:343`); worker replica `RUNTIME_WORKER_CONCURRENCY` (default global) | worker | Runs queue |
| Shared claims per org | 8 | `RUNTIME_ORG_SHARED_CLAIM_CAP` (`:344`) | hub, worker | `org_capacity` wait |
| Machine minutes per org per UTC day | 10,000 | `RUNTIME_MACHINE_MINUTES_PER_ORG_DAY` (`:345`; 0 = unlimited, counted) | hub | claims refused `machine_minutes_exhausted`; org can lower via `PATCH /runtime/settings/machine-minutes` |
| Queue wait | 30 min | `RUNTIME_QUEUE_TIMEOUT_MS` (5 min to 4 h, `:481`) | worker | Run state `timed_out` "N min in the queue"; the PR check is `neutral`, "No capacity to run in time" (nothing ran, not the PR's fault) |
| Capacity wait | 30 min | `RUNTIME_CAPACITY_WAIT_MAX_MS` (0 to 30 min, `:523`; the upper bound is the default, so it cannot be raised) | worker | Run state `timed_out` with `no_capacity`; the PR check is `neutral`, "No capacity to run in time" |
| Run timeout (boot plus probes) | 45 min | none: constant `RUN_TIMEOUT_MS` (`apps/runtime/src/worker/run/run-orchestrator.ts:117`) | worker | `timed_out` "45 min" when no probe was decided (tests stop 3 min before the limit, and a Run that decided some ends with that verdict); the PR check is `timed_out`, "Timed out" (a Run swept while still waiting for room reads as the capacity timeout above) |
| Fork approval window | set when the fork Run is admitted | none | worker | Run state `timed_out` "fork approval expired"; the PR check is `neutral`, "Approval expired" (nothing ran) |
| Boot wait | 15 / 30 / 74 min by consumer | none: constants `READY_TIMEOUT_MINUTES`, `PR_BUILD_READY_TIMEOUT_MINUTES` (`libs/runtime/environment/environment-runtime.ts:472,491`) | hub | `boot_timeout` |
| Setups per environment per UTC day (push-triggered), one per 24 h / limit at most | 12 | `API_RUNTIME_PUSH_SETUP_DAILY_LIMIT` (`runtime-api.config.ts:33`) | API | templates go stale |

Restart rules of section 1 apply to every row.

## 5. Investigate a failed pilot Run

1. Trace: `ssh <vm> 'bash -s' -- <run-id-prefix|latest> [--logs] < scripts/runtime/run-trace.sh` (`scripts/runtime/run-trace.sh:1-10`). Read-only; it needs the `db_postgres` container of the dev stack (`:16`) and ends with the first milestone the Run did not reach. Run ids and org ids stay on the VM; do not paste them into tickets.
2. By hand (`run-path.md` section 4, "First query for any Run"): `runtime_runs` (state, verdict_state, `report->>'reason'`, `report->'bootFailure'`, `report->'capacityWait'`), `runtime_run_events` ordered by `seq`, `runtime_claims` (state, reason), `runtime_claim_blockers` (side, kind, signature).
3. Map `report->>'reason'` with the "Terminal states and their reasons" table in `run-path.md` section 4 (queue, no_capacity, LLM budget, `could_not_boot`, `partly_tested`, `regression`, `halted`).
4. Logs: runtime-worker by `runId`: `run.enqueued`, `run.phase`, `run.finished`, `run.plan.retried`, `run.cold_base.unanswered`; hub by `claimId`: `claim.*`, `step.*`, `claim.acquire.unanswered`, `claim.reconciled_release`, `claim.missing_on_cell`; product worker: `Runtime trigger: enqueued` / `skipped` with `metadata.reason`; API: `LLM budget refused a call`; webhook: `Failed to record the pull request event for Kody Runtime`; release gate: `Kody Runtime release track unreadable` (`release-track-runtime-release.gate.ts`), `Kody Runtime is not licensed to this organization` (`licensed-runtime-entitlement.ts`).
5. No Run at all: read the reply on the PR (the skip lines of `render-skipped-trigger.ts:26-55`; some skips are silent on purpose, `:43-54`), then the outbox row `workflow.jobs.created.RUNTIME_TRIGGER` and the trigger log.
6. A setup that never finished: `runtime.runtime_environment_setups` (`state`, `record`) and `environment_setup.enqueued` in the worker log (`run-path.md` S1-S3).

## 6. Production checklist (later, separate stack)

Not needed for the dev-stack pilot. Fail closed means the process refuses to start (or the route refuses); silent means it starts and a core path gets worse. Source: `docs/runtime/knobs.md` "Defaults that bite" and `apps/runtime/src/shared/config.ts`.

Fails closed (production image, `RUNTIME_PRODUCTION_IMAGE=1`; the API: `NODE_ENV=production` or `API_RUNTIME_PRODUCTION_IMAGE=1`):

- `RUNTIME_SECRET_SEAL_KEY` (the product's `API_RUNTIME_SECRET_SEAL_KEY`, same key) set and not the dev key (hub `config.ts:465-472`; fleet `:599-601`).
- `RUNTIME_RELEASE_VERSION` (worker `:456-457`, fleet `:593`), `RUNTIME_EXECUTOR_ID` unique per worker replica (`:443`), `RUNTIME_FLEET_INSTALLATION` and `RUNTIME_FLEET_HUB_PUBLIC_URL` https (fleet `:606-607`).
- TLS set on a TLS hub: `RUNTIME_TLS_WORKER_CA`, non-empty `RUNTIME_WORKER_ALLOWED_CNS` (`:280-293`); fleet needs `RUNTIME_TLS_CA` plus the worker client certificate (`:614`); fleet and worker CNs must not overlap (`:356`).
- `API_RUNTIME_RUN_TOKEN_SECRET`, `API_RUNTIME_EVIDENCE_SIGNING_SECRET` and the worker's `RUNTIME_EVIDENCE_SIGNING_SECRET` not the dev values (`runtime-api.config.ts:65-65`, `config.ts:475`).
- Dev switches refused: `RUNTIME_TEST_ONLY_PLAINTEXT`, `RUNTIME_DEV_ALLOW_INSECURE_CELLS`, `RUNTIME_ENV_DRIVER=fake`, `RUNTIME_FLEET_FAKE_PROVIDER` (`:285-287`, `:609`).
- `RUNTIME_PLANNER_HOST=worker` needs `RUNTIME_LLM_GATEWAY_URL` (`:459-461`).
- Cell flags that fail fast: `-driver`, `-gvisor-holder-image`, digests instead of tags, `-local-ca` with `-egress-control` (`knobs.md` line after the defaults table).

Fails closed by absence (the feature is off, not the process):

- `API_RUNTIME_RUN_TOKEN_SECRET` unset and `API_RUNTIME_ENABLED` unset: no Runtime in the product (`runtime-feature.ts:10-15`).
- `RUNTIME_ISOLATION_MINIMUM` is `kernel` in the image: cells below it are never placed, claims end `no_capacity` (`config.ts:482`).
- Org release track not `alpha`, or its plan is not Teams or Enterprise (or a trial): 404 (section 2.1).
- `RUNTIME_FLEET_ALLOWED_CNS` empty: fleet routes refuse everyone (`knobs.md` row 20).

Silently degrades (starts, works worse; `knobs.md` rows):

- `RUNTIME_LLM_GATEWAY_URL` unset: recorded responses, not a real LLM (row 11).
- `API_RUNTIME_DATABASE_READ_URL` unset: cell reader 503, egress reader reads nothing (row 14; `runtime-api.config.ts:113`).
- `API_RUNTIME_WEBHOOK_RECONCILER_ENABLED` unset: a lost PR webhook stays lost (row 17).
- `RUNTIME_EVIDENCE_STORE=file` (and `API_RUNTIME_EVIDENCE_STORE` on the API) with more than one worker replica (row 18).
- `OTEL_EXPORTER_OTLP_ENDPOINT` unset, cell `-metrics-addr` loopback (row 19).
- Cell `-gvisor-build-state` false, `-gvisor-build-state-views-dir` empty, `-cell-ca-cert` empty, upstream DNS defaulting to the AWS VPC resolver, mirror flags empty, `-gvisor-mem-limit` 4g, sandbox and browser images empty (rows 1-3, 6-10).
- Pool without `imageStore`, hub without `RUNTIME_IMAGE_STORE_SIGNING_KEY`: no shared PR image (row 4); agent37 pool without `agent37.base` (row 5); `RUNTIME_AGENT37_API_KEY` unset (row 20).
- Concurrency defaults (2 per org, 20 global, row 12).

## 7. Known limits to tell the pilot customer

- GitHub only. `@kody runtime` is recognized only in the GitHub webhook handler (`run-path.md` section 5); setup resolves the default branch from GitHub only (`environment-setup.md:47`). GitLab, Bitbucket, Azure Repos and Forgejo do nothing. A PAT connection works through a source ticket (section 2.2).
- A partly tested PR gets the check conclusion the org chose: `neutral` for the pilot (section 2.3); the default would be `action_required`. The PR comment still says what was not tested.
- Partly tested is normal, not a failure: probes that reached no path, a boot the PR cannot be blamed for, an exercised-lines share under the threshold (default 50, `knobs.md:553`) (`run-path.md` terminal-state table).
- The e2e suite stage: engine, queue, selection and publisher are built; per `run-path.md` section 3 the selection and re-runs (E2, E5) and the final suite check (E6) are unproven live, shard hosts are partial (E3, E4). Do not promise suite results in the pilot.
- A manual Run is limited to 10 per PR per day; a first Run after a setup or a stale template can take much longer than a warm one (build cache, `build-cache.md`).
- Fork PRs are skipped unless a maintainer allows them in the environment's settings (`render-skipped-trigger.ts:33`).
- Kody Runtime is alpha and paid; routes 404 for orgs not on the alpha track or not licensed.

## 8. Rollout order

The Run report the worker sends the product (`RuntimeRunReport`, `libs/runtime/run/run-report.ts`, a strict object inside `RuntimePublishRequested`, `libs/runtime/run/run-messages.ts:483`) gained `budgetCause`, `providerQuota` (the organization's model provider ran out of quota; the same strict object, so the same order applies) and `timeoutCause` (and the `timeoutCause` value `approval_expired`). The consumer that validates it is the product worker, `PublishRuntimeRequestUseCase` (`libs/runtime-publish/application/publish-runtime-request.use-case.ts:167`, hosted by `apps/worker`): an older consumer refuses a message with an unknown field or enum value as `invalid_message`, and the Run's comment and check are never published. Deploy the consumer (`apps/worker`, which carries `libs/runtime-publish`) before, or together with, the Runtime worker that emits the new fields. The dev stack restarts all five services together, so it is safe there; a staged rollout (production later) must order it.

## 9. Pilot cells (no -dev)

> Status (checked against code, 2026-12-01): the repo side is built and unit-tested (the pool template, the hub switch, the App download path). Not run live. Two parts live outside this tree and are unverified here: the agent37 cell base (who writes `-dev` into it) and the GitHub App of the dev stack.

Why: a `-dev` cell keeps personal access tokens, extracts without a network namespace and may use unpinned images (`apps/runtime-cell/cmd/cell/main.go:167,175`, `drivers.go:286-288`), and says so in its hello (`devCell`, `internal/agent/agent.go:344`). The hub takes such a cell only with `RUNTIME_DEV_ALLOW_INSECURE_CELLS=1` (`apps/runtime/src/hub/cell-hub.ts:487-489`). Customer code goes only on cells that name no `devCell`.

Steps, in order:

1. **A cell base without `-dev`.** Built: `-dev` comes from `CELL_ARGS` in `/etc/kodus/cell/cell.env` (the installer's `--dev-cell`), and `build-cell-base.sh` without `--dev` leaves it out (section 10); the first pilot base is a `kodus-cell-pilot-...` template built with `build-cell-base.sh --name <base>` (no `--dev`); no pilot base has been built on agent37 yet. The rest of this step is the background: the pool selects the cell by the agent37 template named in `hostClass.agent37.base` (`libs/runtime/fleet/pool.ts`); there is no per-pool dev flag. The base is built by `scripts/runtime/dev-agent37/build-cell-base.sh`: without `--dev` its `base-setup.sh` leaves `-dev` out of `CELL_ARGS` and fails if it is there (the installer's `--dev-cell` is what writes it). The new base must also: pin every image flag by digest or image id (`-gvisor-holder-image`, `-gvisor-observer-image`, `-gvisor-sandbox-image`, `-gvisor-builder-image`, `-gvisor-registry-image`, `-gvisor-browser-image`; the builder and registry defaults already are, `config.go:30,45`; a tag is refused at start, `drivers.go:296-300`), set `-local-ca` with `-egress-control` (`roots.go:53`), keep the helper image pinned (`-gvisor-helper-image`, empty means busybox by digest), and keep the build state on (`base-setup.sh` sets `-gvisor-build-state` and `-gvisor-build-state-views-dir`). Name it `kodus-cell-<release>-<backend>` (`pool.ts:56`). Check it on a host made from it before saving: `cell preflight -config /etc/kodus/cell/cell.yaml -network` (read-only; flags that only the unit passes in `$CELL_ARGS` are not seen by the staged preflight, `cell-distribution.md:178`).
2. **GitHub App, one per stack.** Create it in GitHub (the owner does this; the repo cannot). Permissions derived from code: Repository contents **read** (the download token, `repository-download-token.ts:6`: one repository, `contents:read`, 1 h, revoked by the cell after its first fetch, `gitsource/github.go:89`), Pull requests **read and write** and Issues **read and write** (the product's review comments), Checks **read and write** (the Run's check run; without it the check is skipped, `github-checks.service.ts:467`, `libs/runtime-publish/README.md:89`), Metadata read (implicit). Webhook URL = `API_GITHUB_CODE_MANAGEMENT_WEBHOOK` of the stack (`http://<public-host>:3332/github/webhook`, `compose.web-origin.yml.tmpl:16`). The events to subscribe to are the product's existing App list; not derived here. Install it on the pilot org's repositories.
3. **API env, by name** (in `.env.local`, never in a compose file): `API_GITHUB_APP_ID` and `API_GITHUB_PRIVATE_KEY` (both required to mint, `github.service.ts:495-512`), `GLOBAL_GITHUB_CLIENT_ID` and `API_GITHUB_CLIENT_SECRET` (the install/OAuth flow, `:517-535`), `API_GITHUB_CODE_MANAGEMENT_WEBHOOK` (set by the rendered `compose.web-origin.yml`). Whether the dev stack's `.env` already has them was not read (secret file); `.env.example:572-586` lists the names. Then in the product UI reconnect the org's GitHub with the App (not a PAT). `API_RUNTIME_DEV_ALLOW_PAT_DOWNLOAD=true` may stay: it hands the raw PAT only outside production and only when the org is not App-connected (`GithubService.issueRepositoryDownloadToken`); without it a PAT org gets a source ticket.
4. **Hub: dev cells off.** Set `RUNTIME_DEV_ALLOW_INSECURE_CELLS=0` in `.env.local` (the dev compose now reads it, default `1`: `docker-compose.dev.yml` runtime-hub; the hub tests `=== '1'`, `config.ts:331`) and recreate `kodus_runtime_hub` only when no Run is live (section 1). The hub then answers a `-dev` hello with nack `dev_cell` and isolation `none` with `insecure_isolation`. The `agent37-dev` pool stops working at the same moment (its hosts boot `-dev`): remove the pilot org from its `allowOrgs` first, or retire it.
5. **Pool.** Render `scripts/runtime/dev-agent37/agent37-pilot.yaml.tmpl` by hand (`sed -e 's/@@PILOT_CELL_BASE@@/<base>/' -e 's/@@ORGS@@/<org-uuid>/'`) to `.runtime-certs/pools/agent37-pilot.yaml` and apply it the way `dev-up.sh` does (`runtime-fleet apply -f /certs/pools/agent37-pilot.yaml`). Do not rerun `dev-up.sh` (it restarts the services, section 1). Same sizes as `agent37-dev` (4x32, 2 h TTL, 120 min Runs), a spec checks they stay equal (`pool-apply.spec.ts`).
6. **Verify.** (a) The new host's cell log hello has no `devCell` (`cell.dev` warn is absent in the hub log, `cell-hub.ts:489`) and the hub accepted it (`runtime-hub` logs the session, no `dev_cell` nack). (b) `select pool_id, spec::text like '%<base>%' from runtime.runtime_host_pools` (database `kodus_runtime`) shows the pilot pool with the new base. (c) A Run (`@kody runtime`) on a repo of the App-connected org: the Run page and `scripts/runtime/run-trace.sh` get past the download; a PAT-connected org downloads through a source ticket (the product's API log shows `Runtime source tarball served` for the redeem, `Runtime source tarball not served` or `Runtime source not authorized` with its outcome otherwise, `Runtime source ticket does not match the expected identity` with the ids and the part that differs for a mixed ticket; on the Run a failure is the blocker `source_unavailable`, an expired ticket `source_expired`), `repository_unreachable` means the App is not installed on that repository or lacks contents:read, or the repository is not among the team's connected repositories (checked by id at mint and at every redeem). (d) The download token is gone after the fetch: the cell revoked it (`DELETE /installation/token`); a cell that logs `personal access token` refusals (`gitsource.ErrPersonalToken`) got a raw PAT, so the API runs with `API_RUNTIME_DEV_ALLOW_PAT_DOWNLOAD=true` where it must not.

## 10. Building the pilot cell base

The dev base runs the cell with `-dev` (`CELL_ARGS` in `/etc/kodus/cell/cell.env`). The pilot runs without it, from a separate agent37 template that the `agent37-dev` pool does not use.

1. Build it from this tree: `scripts/runtime/dev-agent37/build-cell-base.sh --name kodus-cell-pilot-<release> --dry-run`, then without `--dry-run` (`dev-agent37.md`, "Build a new cell base"). Do not pass `--dev`.
2. Without `--dev`, `base-setup.sh` leaves `-dev` out of every `cell.env` and fails if it is there. It turns the build state on: it adds `-gvisor-build-state` and `-gvisor-build-state-views-dir <work dir>/views`, after checking that path is on the work dir's XFS (reflink) and takes an overlay upper layer (`build-cache.md` section 1). Without them every PR build is cold or imports the exported cache (`knobs.md` rows 1-2). Nothing else changes: `cell.yaml` already has `tls.localCa`, and the first-boot enrollment (`cell-host.sh fleet-finish`) makes the cell-local CA on the host and signs the egress, injector and observer certificates with it, so `roots.go` accepts `-egress-control` without `-dev`. The image holds no CA, key or token.
2a. The build ends with the cell's own preflight, run with the base's `CELL_ARGS`; read its output in the build log. On a host made from the base, the running process must list `-gvisor-build-state` and `-gvisor-build-state-views-dir`. On the first Run, the cell log must show `build.cache.input mode=state_seed` (default-branch setup) and then `mode=state` for PR builds.
3. `base-setup.sh` tolerates only the preflight failures that enrollment brings (`cell-cert`, `machine-trust`, `observer-tls`, `policy-key`, `trust-roots`); any other failing check stops the build.
4. `build-cell-base.sh` snapshots the VM as the template and deletes the build VM (unless `--keep`); `ready` is when the template can be used as `agent37.base`.
5. Without `-dev`: no personal access token download (App installation tokens, or a PAT org's tarball from the hub), no fake driver, extraction always in a user and network namespace, images pinned by digest.

## 11. Production release

> Status (checked against the workflows, 2026-12-18): written from `prod-build-push-and-pr-green.yml`, `runtime-cell-base-release.yml`, `runtime-cell-base-image.yml`, `runtime-cell-base.yml` and kodus-infra `prod-post-apply.yml`; the cell base release path has not run in production yet. kodus-infra `stacks/aws/runtime-control-plane/README.md` steps 5, 8 and 9 hold the infra side.

Needs once: kodus-infra's base branch has one `cell_base_template` line in `envs/aws/prod/runtime-control-plane.tfvars` (pools as code). Without it the release gate fails red on every release. A hand-made name there (`kodus-cell-2-2-24`) is fine: the next release builds the canonical template `kodus-cell-a37-<cell commit>-i<installer>` once, whatever cell the old one holds. The cell is `CELL_PATHS` in `runtime-cell-base-release.yml`.

Rules for every step:

- Deploy order: the product (API and `apps/worker`) first, then the Runtime (hub, runtime-worker, fleet), then the cell base. The Run report is strict (section 8, run-path.md "Deploy order for a report change"), and a cell is never newer than its hub (cell-distribution.md, skew policy).
- A Runtime PR's plan shows only its own change. An image or `release_version` it did not set means the branch is behind its base: "Update branch", plan again. prod-post-apply merges an applied PR only from `deploy/prod-runtime-*` and `deploy/prod-cellbase-*`; a PR left open after its apply leaves the base branch behind what runs.
- Clicks per release: none without a cell change; with one, approve once (step 4), apply the image PR (step 6) and the template PR (step 8). The GitHub environment `production-runtime` (no reviewer, deployment branches `main` and tags `X.Y.Z`) holds the same secrets as `production` for these workflows: `INFRA_GITHUB_APP_PRIVATE_KEY`, `RUNTIME_IMAGE_PUBLISHER_ROLE_ARN`, `RUNTIME_CELL_BASE_ROLE_ARN`, `AWS_REGION`; kodus-infra's OIDC subjects name it (`cell_base_runner_github_subjects`, `image_publisher_github_subjects`).
- Build the cell base image only from a release tag or main. A branch commit squashed away later makes every release gate fail (the image's or the pools' commit is not in the repository).

### (a) A release with no cell change

| # | Step | Approval | Skipped or failed | Running Runs |
| --- | --- | --- | --- | --- |
| 1 | Publish release `X.Y.Z`. "Backend: Production GitOps Deploy" runs `build_push_and_deploy` and `runtime_deploy` side by side; each opens a kodus-infra PR: `PROD Deploy: New version X.Y.Z` and `PROD Runtime Deploy: New version X.Y.Z` (hub, worker, fleet by digest, `release_version`) | production, once per job | `runtime_deploy` failed: Discord says so, no Runtime PR, the Runtime stays on the previous release; rerun the job. The product is not affected | none |
| 2 | Apply the product PR (usual process; prod-post-apply checks health and merges) | Atlantis | Runtime PR applied before it: an older `apps/worker` refuses a report with a new field as `invalid_message`, and that Run's comment and check are never published | product only |
| 3 | Apply `PROD Runtime Deploy: New version X.Y.Z` (`atlantis apply -p aws-prod-runtime-control-plane`) once the product is healthy, with no Run live and no template building (the PR's checklist). prod-post-apply merges it | Atlantis | Skipped: the Runtime keeps the previous release until a later release's PR is applied | The apply restarts hub, worker and fleet: in-flight Runs are moved or ended (run-path.md, "Deploys and dead executors") |
| 4 | "Runtime: cell base release" (same release event) runs its gate in `production-runtime` (no reviewer). Its summary says "nothing to build", and the run ends green with no approval asked | none | Failed: nothing changes. The next release compares with the pools again, so no cell change is lost | none |

### (b) A release with a cell change

Steps 1 to 3 as in (a), then:

| # | Step | Approval | Skipped or failed | Running Runs |
| --- | --- | --- | --- | --- |
| 4 | "Runtime: cell base release" gate (pools on a hand-made name count as a cell change). The applied `cell_base_image` packs another cell: the run builds this release's image itself (step 5) and ends red ("The cell is out") with that PR's link until the cell reaches the pools. A release that neither descends from the applied image's commit nor is a later version carrying that image's cell changes (a hotfix after a newer release's image, a main release cut before the hotfix reached main, an image of no release): nothing built, red, a person decides. It already packs this release's cell: the run goes on to step 7's `build`. The gate runs in `production-runtime` (no reviewer); when there is work (an image to build, a template to save) job "Approve the cell release" waits once in `production` | production, once ("Approve the cell release") | Rejected: nothing is built or switched, the run ends red | none |
| 5 | Same run, job "Build the release's cell base image" (`runtime-cell-base-image.yml`, `installer_commit` at its default). Opens `PROD Runtime Deploy: cell base image <commit>-i<installer>`. Runs in `production-runtime` after step 4's approval. By hand only when that job failed: Actions, "Runtime: cell base image", from tag `X.Y.Z`, environment `prod` (by hand it asks for the `production` approval) | none (approved at step 4) | No image PR; the pools stay on their base, and the release run stays red | none |
| 6 | Apply that PR. It changes only `cell_base_image`, which only the cell base build task reads; prod-post-apply merges it | Atlantis | Step 7 stops again at the gate | none |
| 7 | Run "Runtime: cell base release" by hand, environment `prod`, `commit` = the release commit (kodus-infra prod-post-apply does it after step 6 once its dispatch is set up). Re-running the release run also works. `build` runs the cell base task in AWS (log: the fleet's log group, `cell-base/...`), boots a VM from the template and checks its cell version; `infra_pr` opens `PROD Runtime Deploy: cell base template <name>`. A dispatch asks no approval (the gate, `build` and `infra_pr` run in `production-runtime`, which takes only `main` and `X.Y.Z` tags): the apply of step 6 was the decision, and step 8's is the next one | none | `build` failed: nothing switched; a rerun boots and checks a template agent37 already holds instead of building it again | none |
| 8 | Apply the template PR after step 3 of the same release. It rewrites only the `fleet/pools` secret; prod-post-apply merges it | Atlantis | The fleet does not read the secret: nothing changes until step 9 | none |
| 9 | kodus-infra prod-post-apply job `fleet_apply` runs the fleet-apply task after step 8's apply (kodus-infra README step 8): `--dry-run`, then without it. It writes the pools; new hosts start from the new base. By hand (AWS CLI, same task) only when that job failed | none | Failed: the job comments the rollback on the template PR; pools stay on the old base, and the secret and the database disagree until the next fleet-apply | Running hosts keep their cell. A Run whose two sides boot on different bases ends partly tested (run-path.md row 12) |

Known cost after a base switch (step 9): environment templates are per cell base. Runs wait for the rebuild of their environment's template, or boot from the new base and build cold until it is rebuilt (run-path.md row 9 and T1; host-providers.md, "A new cell base rebuilds the template"). The first switch away from a hand-made name pays this once, even when the cell did not change.

Rollback of a base: revert the template PR, apply, run the fleet-apply task. The old template stays on agent37.
