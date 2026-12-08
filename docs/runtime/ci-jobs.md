# CI jobs: Kody Runtime runs any job a repository needs (2026-11-28)

> Status (checked against code 2026-11-28): proposal. No `.kodus/ci.yaml`, job model, importer or CI-job engine exists in the code; only the e2e suite engine it generalizes is built (e2e-suites.md).

Written from the code of branch `kody-runtime/pr` (HEAD `70bb06db19`). A line marked "unverified" was not
run or not read to the end. Terms are in [glossary.md](glossary.md). Related: [e2e-suites.md](e2e-suites.md) (the engine this
generalizes), [host-providers.md](host-providers.md) (perRun hosts, templates), [shared-image-store.md](shared-image-store.md),
[build-cache.md](build-cache.md), [kept-checks.md](kept-checks.md), [monorepo-speed-and-targeting.md](monorepo-speed-and-targeting.md).

## 1. Thesis: market, our bet, the metric

**Market (sources in section 19).**

| Who | What they sell | What it teaches |
|---|---|---|
| GitHub Actions | The workflow / job / step model, `needs`, `strategy.matrix`, `concurrency`, required checks, a marketplace of actions | It is the format customers already have. A skipped job reports success to a required check, so path filters and required checks fight each other |
| Blacksmith, Depot, Namespace | Faster runners behind a one-line `runs-on` change, plus cache locality (NVMe "sticky disks", cache volumes, a cache next to the runner) | Migration cost is the product: they win by asking for one line, not a new syntax. Cache next to the CPU is the lever they all pull |
| Buildkite | Your agents, a control plane, dynamic pipelines (a script uploads steps while the build runs), concurrency groups | Generated work must be bounded and signed, or any job can add steps |
| Tekton (+ Pipelines-as-Code, Triggers, Chains) | Tasks and Pipelines as typed objects, `finally`, `matrix`, results between tasks, signed provenance observed by a controller | `finally` and signed provenance are good ideas; Kubernetes objects as the user's file format is the cost |
| Dagger | A DAG of sandboxed functions on one engine that owns sandbox, scheduler, cache and tracing | Layer cache and cache volumes are two different caches |
| Earthly (CI and Satellites) | Earthfiles, remote runners | Earthly CI shut down on 2023-10-01: prospects saw "all CIs are the same, just different syntax", feared migrating scripts, and could not verify a speed claim on a call; Earthly Cloud shut down in 2025. A new format plus an unproven claim did not sell |

**Our bet.** We do not sell a faster runner and we do not ask for a new syntax. Kody Runtime already owns three things a runner
vendor does not: **the PR's own environment, built once and shared** (image store, template, build state), **a record of which
tests a change can reach** (coverage map and selection), and **a classifier that says whose fault a red is** (re-run on PR and
on main). A general CI is these three applied to every job the repository has, entered through the repository's own
`.github/workflows` (no new file to start), and proven on the customer's own pull requests before anything is switched.

**Metric.** On the same pull requests, against the repository's current CI: same verdict (zero green-on-ours,
red-on-theirs), shorter wall time, fewer billed minutes, fewer red checks the PR did not cause. Section 17 lists the numbers.

What this is not: a replacement for deploy pipelines, release automation or a marketplace (section 18).

## 2. What exists and what this reuses

| Exists | Where | Role here |
|---|---|---|
| Suite engine: plan, shards, dynamic queue (`SKIP LOCKED`, leases), re-run, classifier, lazy baseline, publisher | `apps/runtime/src/worker/suite/`, pure rules in `libs/runtime/suite` | The engine of a `tests` job (section 3.4); its stores and claims are reused |
| `SuiteMode` `run \| ci \| baseline \| shadow` | `libs/runtime/contracts/runtime-commands.ts:446` | CI mode is the entry this design widens; `shadow` already means "run, never publish, never block" |
| Detached exec and polling | `worker/suite/detached-exec.ts` | Every job's command (a 10 s lint and a 40 min build use the same path); `exec` caps at 600 s and 192 KiB per call |
| Claim consumer `suite`, bound key `suite:<org>/<run>/<shard>`, extra hosts 62 and 63 | `libs/runtime/contracts/enums.ts:170`, `per-run-host.ts` | Model for a `ci` consumer and bound key (section 4) |
| Environment template (agent37 template of main's build), PR image once for all shards, build cache | host-providers 8.2, shared-image-store 14 and 15, build-cache 3 | The image and the cache of every job (sections 4 and 8) |
| Machine sizes `small` 2 CPU / 4 GB, `medium` 4 / 8, `large` 8 / 16 | `libs/runtime/contracts/machine-size.ts:27` | `machine:` of a job |
| Workflow reader: job names, run commands (cut at 140 chars), env names, matrix size, `--record` stripping, never values | `libs/runtime/api/application/recipe-author/ci-evidence.ts`, `suite-candidate.ts` | Starting point of the importer (section 3.2); it keeps no values by design, so the importer is a second reader with its own rules |
| Check publisher with its own key per slot, 50 annotations per request | `libs/runtime-publish`, e2e-suites 10.1 | One slot per job plus a roll-up (section 7) |
| Fork approval before a claim, sealed secrets as placeholders swapped at egress, approved egress hosts | `run-orchestrator.ts:241`, e2e-suites 13 | The whole job security model (section 11) |
| Cost per claim from `usd_per_hour`, usage report line `suite`, org ceiling | e2e-suites 12.3 | The cost model (section 10) |

Not found: a scheduler in `apps/runtime` (grep of `src` for cron or scheduled workflows finds none; the template rebuild is a periodic
pass, `REBUILD_WINDOW_MS` 24 h), and no handling of GitHub's `merge_group` event (grep of `apps` and `libs`). Both are built here
(sections 6 and 9).

## 3. The job model

### 3.1 Where a job is declared: a worker-only `.kodus/ci.yaml`, fed by an importer

Three options.

| Option | For | Against |
|---|---|---|
| A. Add `jobs:` to `.kodus/workspace.yaml` | One file | `RecipeSchema` is a `z.strictObject` and the Go cell must accept every key (`RECIPE_UNAPPLIED_KEYS`, held to the cell's list by the recipe contract). Every CI edit would touch a file the cell parses. The recipe is the environment; a job is not |
| B. Only import `.github/workflows` | No new file; the Blacksmith/Depot move | Actions semantics we cannot all run (section 3.3), expressions, marketplace actions; every unsupported feature is a hole with no place to fix it |
| C. **Native `.kodus/ci.yaml` (worker-only) plus an importer that writes it** | The worker reads it; the cell never does (no Go change); the importer's output is a file the customer reviews and edits, with `origin: inferred` like an inferred recipe; unsupported things have a place to be fixed | A new format. Mitigated: nobody writes it first |

**Recommendation: C.** The customer's first contact is `kodus ci import` (or the product doing it for them) reading
`.github/workflows/*.yml` and showing the native file plus a parity report (what ran, what was skipped and why). The suite block stays in
`workspace.yaml` as today (it is read by the cell's list as "known, ignored") and appears in `ci.yaml` as `use: suite`.
The lesson from Earthly is the reason for the importer: the file we ask for must be one the user did not have to write.

```yaml
# .kodus/ci.yaml (worker-only; strict schema in libs/runtime/ci, pure, no I/O)
version: 1
origin: inferred                 # inferred | authored; the web shows which jobs were inferred
on:                              # section 6
  pull_request: { types: [opened, synchronize, reopened, ready_for_review] }
  push: { branches: [main] }
  merge_group: {}
  schedule: [{ cron: "0 4 * * *", ref: default }]
  comment: true                  # @kody ci [job ...]
concurrency: { group: "pr:${pr}", cancel: superseded }       # section 6.3
defaults: { machine: small, timeout: 15m, service: ci }      # service: compose service whose container runs the steps
caches:                          # section 8
  pnpm: { key: [pnpm-lock.yaml], paths: ["~/.local/share/pnpm/store"], scope: main+pr }
jobs:
  install:
    steps: [{ run: "pnpm install --frozen-lockfile" }]
    cache: [pnpm]
  lint:
    needs: [install]
    steps: [{ run: "pnpm lint" }]
    baseline: lazy               # whether a red is judged against main (section 7.3)
  typecheck:  { needs: [install], steps: [{ run: "pnpm tsc --noEmit" }] }
  unit:
    needs: [install]
    machine: medium
    tests: { runner: jest, command: "pnpm jest {specs}", specs: "**/*.spec.ts", results: { junit: "results/*.xml" } }
  build:
    needs: [lint, typecheck]
    steps: [{ run: "pnpm build" }]
    artifacts: { out: ["dist/"] }
  e2e: { use: suite, needs: [build] }                          # the e2e job is the suite block of workspace.yaml
  report:
    finally: true                # runs after every job settled, whatever happened
    steps: [{ run: "node scripts/summarize.js" }]
```

### 3.2 Importing `.github/workflows`: what maps, what does not

The importer reads each workflow as untrusted YAML (`UNTRUSTED_YAML` limits), at the commit the environment follows. It produces the native
file or, per job, **a reason it could not**. It never imports a job partially and never silently drops a step: a partial job
could go green where theirs goes red, the one outcome parity forbids.

| GitHub Actions | Native | Note |
|---|---|---|
| `on: push / pull_request(types) / schedule / workflow_dispatch / merge_group` | `on:` | `workflow_dispatch` becomes the comment trigger and a button |
| `jobs.<id>`, `needs` | `jobs.<id>`, `needs` | Dependents of a failed or skipped job are skipped unless the job says `when: always` (the GitHub rule, documented) |
| `runs-on` (any label, `blacksmith-8vcpu`, `depot-...`) | `machine:` | Mapped by label table to `small/medium/large`; unknown or `self-hosted`: not imported |
| `steps[].run`, `shell`, `working-directory`, `env`, `defaults.run` | `steps[]` | `shell: bash` and `sh` only; others not imported |
| `strategy.matrix` (static lists, `include`, `exclude`), `max-parallel`, `fail-fast` | `matrix:` | Expanded at plan time (3.5) |
| `timeout-minutes`, `continue-on-error` | `timeout`, `allow_failure` | Above 60 min: not imported (section 5) |
| `if:` | `when:` | Only status functions (`success() failure() always() cancelled()`), `github.event_name`, `github.base_ref`, `github.ref`, `matrix.*`, `needs.*.result`, and `changed:` path filters. Anything else: not imported |
| `${{ secrets.NAME }}` | `secrets: [NAME]` | Resolved to the environment's sealed secret by name or not imported (section 11) |
| `${{ expr }}` elsewhere | not imported | No expression engine: our grammar is closed (`matrix.x`, `env.X`, `github.sha`, `hashFiles()` in cache keys) |
| `actions/checkout` | built in | The claim already holds the repository at the sha |
| `actions/setup-node`, `setup-python`, `setup-go`, `setup-java`, `pnpm/action-setup` | toolchain check | The job image provides the toolchain; the importer reads the version asked for and a parity probe (`node -v`) checks it. Mismatch: not imported |
| `actions/cache` | `caches:` | `key`, `restore-keys`, `path` map; scope rules in section 8 |
| `actions/upload-artifact`, `download-artifact` | `artifacts` / `inputs` | Section 3.7 |
| `docker/build-push-action`, `setup-buildx` | not imported (v1) | Image builds belong to the environment's own BuildKit path; a job that builds and pushes an image is a release job (section 18) |
| `services:` (job service containers) | not imported (v1), proposal | The cell composes only the environment's compose file; the recipe author proposes adding the service to the compose file, as it does for the e2e service |
| `container:` | `service:` | Only a compose service of the environment; `image:` of a job is refused for the reason e2e-suites 4 gives |
| Local composite actions (`./.github/actions/x`) and local reusable workflows | expanded inline | Steps are data |
| Marketplace JavaScript or Docker actions, remote reusable workflows | not imported | Listed in the parity report with the job they block |

For scale of the gap: `nektos/act`, the open source local runner of the same format, documents that it cannot be made completely compatible
and lists services, `concurrency` and `run-name` as unsupported. A subset is the honest scope; the parity report is how the customer
sees the edge of it before relying on it.

Expressions are the sharp edge. GitHub's `${{ }}` is evaluated into shell text; the closed grammar above removes that class (a value never
becomes code), and `when:` takes Tekton's shape (an `input`, an `operator` of `in` or `notin`, `values`) rather than a free expression.

### 3.3 Steps, status and the job's own life

- **Step.** `run` (a command in the job's service), plus `env`, `cwd`, `timeout`, `allow_failure`, `id`, `when`. No `uses` in the native
  format: what a marketplace action did is either built in (checkout, cache, artifacts) or a command.
- **Job states.** `queued | running | success | failed | skipped | cancelled | neutral | infra`. `neutral` and `infra` are ours
  (section 7.2): a red the classifier did not blame on the PR.
- **`finally`.** Two levels. A job's `finally:` steps always run after its steps, also after a failure, a timeout (kill, then a 60 s
  grace) and a cancel; they are how a job stops a database it started or uploads logs. A job with `finally: true` runs after every other
  job settled, receives `KODUS_NEEDS` (JSON of each job's state, never its secrets), and its failure fails the run. This is Tekton's
  `finally` (runs in parallel after all tasks, can read the statuses, a failure fails the PipelineRun) and not GitHub's `if: always()`,
  which is per job and has no "after everything" meaning.
- **Retries.** `retries: n` (max 2) re-runs a job only for `infra` causes: host lost, runner crashed with no result, services unhealthy at
  start, the closed list of e2e-suites 9.2. A test or command failure is never blindly retried: it goes to the classifier (7.3), which re-runs once and
  says what the result means. This is the one deliberate difference from Tekton's `retries` and GitHub's step-level retry actions: a
  retry that makes a red green hides the thing the classifier exists to report. `allow_failure: true` (Tekton `onError: continue`, GitHub
  `continue-on-error`) keeps the job red in its own check and green for `needs`.
- **Timeouts.** Per step, per job (default 15 min, max 60), per run (120 min, the host's `maxRunMinutes`). The job's timeout starts when
  its command starts; boot and image pull are not charged to it (the rule the suite already has).

### 3.4 Job kinds: `steps`, `tests`, `suite`

| Kind | What it is | Engine |
|---|---|---|
| `steps` (default) | An ordered list of commands in one claim: lint, typecheck, build, a custom script | New `JobRunner`: acquire claim, `runDetached`, collect, store, publish. |
| `tests` | A runner with a spec list: `jest`, `vitest`, `pytest`, `go test`, `cypress`, `playwright`, with `{specs}` | The suite engine as built: shards, dynamic queue, per-spec results, spec stats, re-run classifier |
| `suite` (`use: suite`) | The e2e block of `workspace.yaml`, with baseline, coverage map and selection | Unchanged; it is a `tests` job plus the 6.1 and 7.2 machinery of e2e-suites |

The generalization is that **the suite block's schema becomes the `tests` schema** (factor `RecipeSuiteSchema` into a shared `TestsSchema`),
and the runners list grows with the JUnit adapters (`junit.ts` already parses; each runner needs its reporter flag, the same job
`suite-adapters.ts` does for Cypress and Playwright). Unit tests get sharding, longest-first balance, duration memory, and the classifier for free. What
they do not yet get is selection: the coverage map is browser plus server V8 coverage collected on the baseline; for unit tests a
runner-native "related tests" mode (`jest --findRelatedTests`, `vitest --changed`) is the cheap first source, and the V8 map is a
later step (D9).

### 3.5 Matrix and generated jobs

- **Static `matrix:`** (axes, `include`, `exclude`, `max_parallel`) expands at plan time into legs of one job. A leg is a claim and a row in
  `runtime_ci_jobs`, not a check (section 7.1). Default `fail_fast: false`: a red leg does not cancel its siblings, because the
  classifier needs them to say whether the red is the PR's. (GitHub's `fail-fast`, when true, cancels in-progress and queued legs.)
  Tekton's `matrix` fan-out is the same idea over task params; its beta status and the 256-leg style limits of Actions argue for a
  bound: **64 legs per run**, a plan that exceeds it is refused with the number.
- **Dynamic jobs.** A job with `emits: jobs` may write a native `jobs:` document to `$KODUS_EMIT` (Buildkite's generator piping to
  `pipeline upload`, which inserts steps after the caller). Rules from Buildkite's own guardrails: bounded (64 total, one level deep, no
  emit from an emitted job), each emitted job needs a stable `id` (so a retry never duplicates), **and an emitted job can only narrow
  the policy of its parent**: same or smaller `machine`, no new `secrets`, no new `egress`, no `trust` change. Emission is how a
  monorepo says "one job per changed package"; the static `changed:` filter covers the common case without it.

### 3.6 Environment and secrets in a job

- `env:` plain values only (16 entries per job, as the suite block). Names that look like secrets are refused as values (the existing
  `SECRET_NAME` rule), as `suite.env` does.
- `secrets: [NAME]` binds an environment sealed secret to the job. The value is a placeholder swapped by the credential injector at
  the egress to approved hosts; the job never holds the plaintext (AGENTS.md: "Workflow inputs and step outputs never hold a usable
  secret"). A job that needs the raw value (signing a file, computing an HMAC locally) cannot run here (section 18).
- Fork PRs get no `secrets` and no approved egress, and wait for approval (section 11).

### 3.7 Artifacts and outputs between jobs

- `artifacts: { name: [paths] }` on a job uploads those paths as `job-artifact` evidence (a new type beside `suite-artifact`; redacted
  like all evidence, S-51; budget 200 MB per job and 1 GB per run, proposals). `inputs: [{ from: build, artifact: out, to: . }]` on a
  dependent job downloads them before its first step. Through the store, always: two jobs packed on one host (section 4.2) do not
  share a disk path, because the packing is an optimization that must be invisible.
- `outputs:` are small strings a job writes to `$KODUS_OUTPUT` (1 MiB per job), read by dependents as `needs.<id>.outputs.<name>` in
  `env:` only. The engine runs the redaction before storing and skips a value that matches a secret or canary (GitHub does the same:
  "outputs that may contain secrets are skipped with a warning").

## 4. Where a job runs

### 4.1 The image and the checkout: what we already build

A job's container is a **compose service of the environment** (`service:`, as the suite's `exec.service`; docker-gvisor only, hello feature
`execService`). The environment's PR image is built once (shared-image-store 15: the Run's PR claim publishes `pr-<sha>`, every other claim
pulls it, `awaitPrImage`). A job on the same PR therefore starts from an image that exists, not from a build.

Three consequences, one of them unverified:

1. A repository whose lint needs only `node_modules` and sources can name any service built from a Dockerfile with `COPY . .` and the
   install (the shape `authored-dockerfile-e2e.ts` already writes for the e2e service). The recipe author gets a sibling: a `ci`
   service from `.kodus/Dockerfile.ci` when the repository's workflows run commands no existing service can.
2. A job that is not an app (lint) must not pay the app's boot (databases, emulators, seeds). **Unverified: whether a claim can bring up
   only some compose services.** The recipe has `profiles` (`RECIPE_LIMITS.profiles`); a job would name `up: [services]` and the worker
   map it to profiles. Build step 4 starts with a failing test that decides it against the cell's behavior; if the cell cannot, the
   fallback is a `ci` profile in the compose file the author writes.
3. The job runs at the PR's sha (the claim downloads the repository with a per-claim token, as a suite shard does) and the default
   toolchain is whatever the service image carries. The parity probe of 3.2 checks the version the workflow asked for.

### 4.2 Hosts: perRun, and one host shared by the jobs of a run

A job gets a **claim** (consumer `ci`, side `pr` or `base`), not a host. A `perRun` host is created from the environment template (10 to
20 s, proven live) and bound to `ci:<org>/<ciRun>/<n>`.

- **Packing.** Jobs of one CI run share hosts: the planner packs jobs by declared `machine:` onto `large` hosts (8 vCPU) up to the
  cell's memory reserve (1024 MB, `-memory-reserve-mb`, the same check `candidatePools` makes for a Run pair). Eight `small` jobs
  (2 CPU each) cost one host, not eight. The image is pulled once per host.
- **Isolation inside a host.** Each job is its own claim: its own network, machines, observer, lease and egress policy (gVisor under
  the microVM). What is shared on a host is the disk cache of the same run only (section 8), and that is by design: same PR, same trust.
- **Never packed together:** another org, another PR, a PR and main, a fork and a same-repo PR, a `secrets` job with a job that has none
  from a different trust class. A host serves one bound key of one org (host-providers decided), which a `ci` key keeps.
- **Spread.** The planner never queues behind a missing host: `min(wanted hosts, pool headroom)`, then more jobs per host (the rule of
  e2e-suites 5). A job waits for its `needs`, so a run's width is the DAG's width, usually 2 to 4 hosts.
- **Lifecycle.** The same `fleet.perRun` workflow, `snapshots: false`, destroyed when the run's last claim ends; the dead-man TTL and
  `maxRunMinutes` 120 stand. A `tests` job keeps its shard hosts as today, and its extra hosts 62 and 63 (fresh and main) are the
  generalization point: main-side jobs of the classifier (7.3) use the template host.
- **agent37 admission.** Only Kodus's own org is admitted on agent37 until legal accepts customer data at rest (decided; host-providers 14.2).
  CI writes more at rest than a suite (logs, artifacts, caches, per-push) so the same gate covers it (section 16, D1).

### 4.3 Run mode and CI mode with several jobs

Run mode is unchanged (the suite is a stage of the Run, its own workflow `runtimeRunSuite` on the suite queue, beside the Run's Kody verdict). A repository with `ci.yaml` that names `use: suite`
and a Run on the same PR would run the suite twice. Rule: `suiteRunId` is derived from (environment, PR sha, job id), so the second
request finds the first and starts nothing (the idempotency identity already exists). The suite's own check slot publishes once.

## 5. Limits that differ from GitHub Actions

A customer must see these before cutting over; the importer's report says each time one applies.

| GitHub Actions | Here | Why |
|---|---|---|
| Job up to 360 min (step max 360, documented) | 60 min per job, 120 per run | Host `maxRunMinutes` 120, dead-man TTL 7200 |
| Marketplace actions, JS and Docker actions | Not supported | Section 3.2 |
| Windows, macOS runners | Not supported | The Runtime is Linux cells |
| Job service containers | Compose services of the environment | Section 3.2 |
| Concurrent jobs by plan | `RUNTIME_SUITE_PER_ORG` 2 today; a `ci` equivalent (default 4) | Section 6.3 |
| Any `${{ }}` expression | Closed grammar | Section 3.2 |
| Raw secrets in env | Placeholders at egress | Section 3.6 |

## 6. Triggers and concurrency

### 6.1 What starts a run

| Trigger | Mechanism | Built or new |
|---|---|---|
| `pull_request` (opened, synchronize, reopened, ready_for_review) | The webhook that starts Runs creates a `CiRun{prSha, mergeBase}` (command `RuntimeCiRequested`, the product mints one download token per claim, as it does for a suite) | New command, existing webhook |
| `push` to the default branch | `runtime.default_branch_push.observed` already exists (coalesced, 12 per environment per UTC day); a push also requests the main jobs whose `baseline:` is due (7.3) | Reuse |
| `merge_group` | GitHub requires required checks to run on the merge queue's commit; **not handled today (grep)**. A `merge_group` run is a CI run on the queue's sha; without it a required check never reports and the queue stalls. Unverified: how the product's webhook receiver treats the event | New |
| Comment | `@kody ci`, `@kody ci lint unit`, `@kody ci rerun failed`. Tekton's Pipelines-as-Code uses ChatOps commands for the same (its page was not read: unverified) | New parser beside `@kody runtime` |
| `schedule` | The Runtime has no scheduler (section 2). A scheduled run is a CI run on the default branch's head; its trigger is a DBOS scheduled workflow in the worker, one per environment with a `schedule`, under `DistributedLocks` (AGENTS.md: work that runs once per cluster takes a lock) | New |
| Manual | A button on the CI page, same command | New |

### 6.2 Which definition runs

`.kodus/ci.yaml` at the **PR head** defines the commands; the environment, egress, secrets, machine ceiling and publication rules are
**clamped to the default branch's** (section 11.2). This narrows the decided "the recipe is read from the default branch (S-52)" for jobs
(conflict C2, section 16). The suite block keeps the decided rule exactly: read from the default branch.

### 6.3 Concurrency and cancel-superseded

`concurrency: { group, cancel: superseded | queue | none }`.

- PR runs default to `superseded`: a new push to the PR cancels the previous CI run (the suite already cancels on a new head through
  `SuiteInputs.signal`, and `cleanup` releases claims and demand). Cancel is checked at each job boundary and at each poll.
- Default-branch runs default to `queue` ordered (Buildkite's `ordered` method: in creation order, which suits anything that writes
  to shared state), not cancelling: every main commit keeps its own record for the observation store.
- Limits: per org `RUNTIME_CI_PER_ORG` (default 4), global, and the `ciMinutesPerDay` ceiling (section 10). A cancelled job in a
  superseded run is `cancelled`, never `failed`, and its check closes `cancelled`.

## 7. Results and publishing

### 7.1 What the PR shows

GitHub matches a required check by name, and a skipped job reports success. Both are traps: renaming a matrix leg breaks branch
protection, and a path-filtered workflow leaves a required check pending forever. So:

- **One roll-up check, `Kody CI`, always created** on the head, even when every job is skipped or nothing was selected. This is the
  one a repository marks required. Its conclusion is computed from the jobs (7.2). Required checks have one stable name.
- **One check per job, `Kody CI / <job id>`**, opened `in_progress` at the job's start, closed at its end. Matrix legs and tests
  shards are folded into their job's check (a table of legs in the summary), never separate checks: the name stays stable when the matrix
  changes. A repository with more than 12 jobs gets per-job checks only for jobs that name `check: true` (check noise is a cost); the
  roll-up lists all.
- **Annotations** from `tests` jobs as in e2e-suites 10.1 (at most 50 per request, the rest in follow-up updates of the same check
  run); `steps` jobs annotate nothing by default.
- **Logs.** A check's output is small; the check links to the CI page. New evidence type `job-log`: append-only chunks per job, redacted
  before they leave the claim, with an overlap window so a secret split across two chunks is still caught; cap 50 MB per job, truncated
  with a marker. The page tails with a short poll (2 s) of the hub, which reads the poller's chunks (the poller already tails the log
  per short `exec`, 192 KiB per call). No SSE in v1.
- **Re-run.** "Re-run failed" and a per-job re-run (the check's own "Re-run" button comes back as a `check_run.rerequested`
  webhook; unverified that the GitHub App subscribes to it) create a `CiRun` of scope `failed | job` with `needs` re-satisfied from the stored
  results of the previous run (a job that succeeded on the same sha is not re-run, the rule `RuntimeSuiteRetried` has).

### 7.2 Conclusions

| Job state | Meaning | Roll-up counts it as |
|---|---|---|
| `success`, `skipped` by `when` with a recorded reason | green | pass |
| `failed` + class `regression` or an unclassified `steps` failure the PR caused | red | fail |
| `failed` + class `pre_existing` (red on main too, same signature) | not the PR's | pass, listed |
| `failed` + `flaky` (passed on the PR re-run) | not blocking | pass, listed, flake counter up |
| `infra` | our fault or the host's | neutral, never fail |
| `cancelled` | superseded | neutral |

`gate: strict` (the suite's D4 key) makes `neutral` fail; default is `neutral` for a roll-up with no failure and some unclassified.
The roll-up's summary has one table: jobs, state, class, host-minutes, wall time, and the sha of main it was judged against.

### 7.3 Flake handling: the e2e classifier, per job

Unit of classification: a test for `tests` jobs (exactly e2e-suites 9.3, 9.4, 9.5, 9.6), **the job for `steps` jobs**.

- A `steps` job that failed on the PR is re-run **once** on the same host (the claim and the checked-out PR are still there), and, in
  parallel, its main side is looked up: the stored observation for (job, job digest, merge base or template sha) from
  `runtime_suite_main_observations` generalized with a `job_id` column; only when none exists does a template host run it at main's
  sha (extra host 63). Same table as 9.3: PR re-run passed = `flaky`; failed twice and passed on main = `regression`; failed on both with the
  same `errorSignature` = `pre_existing`; different signature = `pre_existing_changed`.
- `errorSignature` of a command job is the first error line of the log with numbers, hashes and ports normalized (the existing
  normalizer; a tool whose first error line is a banner needs a per-tool extractor: `tsc` and `eslint` formats first). The classifier
  never reads the log with a model, as today.
- **Mass failure:** more than half of the jobs of a run failed in the same first pass: no re-runs start; the roll-up says "most of CI
  failed; this is usually the environment" (the 25% rule at job granularity; the threshold is D8).
- **Lazy main, by job.** `baseline: lazy` (default) reuses what main said; `always` runs the job on every main commit (cheap jobs:
  lint, typecheck); `never` skips it. Cadence and digest rules of 7.2 in e2e-suites apply per job digest.
- Kody's deterministic stance holds: no skipping of tests in the customer's repository, only stopping them from blocking.

## 8. Caching

Three layers, with a single poisoning rule (the one decided in build-cache 3 and S-52): **what main's setup wrote is read by everyone; a PR
writes only a scope no main job reads.**

| Layer | Holds | Written by | Read by | Mechanism |
|---|---|---|---|---|
| Image layers | The service image's BuildKit layers | The default branch's setup / template build (decided: `cache` right for the template claim only) | PR builds, as `--import-cache type=registry` | Exists: build-cache 4, shared-image-store 14 |
| PR image | The PR's built image, once per sha | The Run's PR builder or the first job that needs it | Every claim of that PR | Exists: shared-image-store 15 |
| Tool caches (`~/.pnpm-store`, `~/.npm`, `~/.cache/pip`, `~/.gradle`, Go modules) | Download and compile caches | **main scope**: the template's disk (cache mounts in the build state, written only by the default branch); **PR scope** `pr:<number>`: job caches of that PR | main scope by all, PR scope only by that PR | New: `caches:` (below) |

`caches:` mirrors `actions/cache` (a key from files, ordered restore keys, paths) with two differences. Scope is explicit
(`main`, `pr`, `main+pr`; default `main+pr`: read main's, write the PR's own), and a restore on a host that carries main's scope is **a local
mount, not a download**: the template snapshot already holds the cache the default branch built. That is the same lever the fast-runner
vendors pitch (Blacksmith's sticky disks: NVMe next to the runner, a cache of a few GB restored in seconds in the vendor's own benchmark against about
a minute for GitHub's cache; Namespace's cache volumes shared across runs; Depot's cache "scoped by repository, not by branch"), obtained
because the template is an agent37 snapshot. These are vendor figures, not ours; step 7 measures ours.

- **PR scope** is content-addressed tars in the image store under `o-<org>/pci-<env>-<pr>` (the shared-image-store 7 precedent: a PR claim
  writes a repository of its own that setup, template and main never read). It lets the second push of a PR start warm. A fork PR's scope is
  its own too.
- **Limits** (proposals): 2 GB per cache, 10 GB per environment in PR scope, entries unused 7 days evicted (GitHub's Actions cache: 10 GB
  per repository, oldest evicted; Blacksmith evicts sticky disks after 7 days idle). Main scope has no entry limit beyond the template's disk.
- **Immutability.** A key is written once (GitHub's rule); a hit on `restore-keys` is a partial hit and the job re-saves under the full key.
- **Dagger's distinction** is kept: layer cache (build steps) and volume cache (a directory that outlives the build) are different
  things. Our "tool caches" are volumes; our "image layers" are layers; neither is merged into the other.
- Not cached: `node_modules` itself (cache the package manager's store, as Dagger's own guidance advises), build outputs of a PR beyond
  PR scope, anything a `secrets` job produced.

## 9. How the suite engine generalizes

| Piece | As is | Changes |
|---|---|---|
| `libs/runtime/suite` pure rules: balance, plan, queue, order, classifier, digest, error signature, select, repush, shadow | yes | The classifier gets a job-level input (no test titles); `plan` takes more than one suite per environment |
| `detached-exec.ts` (start once, poll under 60 s) | yes | Used by `JobRunner` for every job |
| `PgSuiteQueue`, leases, `SKIP LOCKED` | yes | `tests` jobs only |
| `PgSuiteSpecStats` (wall time a spec costs a shard) | yes | Also a **job duration** row, used to pack hosts and to estimate cost before a run starts |
| `PgSuiteMainResults` (observations, `mainSpecHistory`) | schema | `job_id` column; a `steps` job writes one row with an empty spec |
| `PgSuiteBaselines`, coverage maps, `runtime_suite_selection_state` | schema | Keyed by (environment, `job_id`): two test jobs in one environment need two baselines. `suite_digest` already includes the block, so keys never collide; the column makes the lookup exact |
| `SuiteEngine.cleanup`, cancel via `signal` | yes | Called per job and once for the run |
| Claims, `awaitPrImage`, egress, sealed secrets, fork approval | yes | New consumer `ci` (D3) |
| `SuitePublisher` | partly | Slot per job, roll-up, annotations paging reused |
| `SuiteService.run(cmd, step)` DBOS workflow `runtimeSuite` | as the unit of a `tests` job | A new workflow `runtimeCi` expands the DAG, starts a child per ready job (stable step ids per job and leg, as AGENTS.md "Workflow code" requires: deterministic, ids from `stableStepId`, concurrent steps started in a fixed order), joins, runs `finally` jobs, then publishes the roll-up |
| Usage report line `suite` | yes | A `ci` line split `steps | tests | rerun | shadow` |
| Web: Run page "e2e suite" tab | yes | A CI run page: DAG, per-job state, logs, artifacts, "why skipped" |

New modules: `libs/runtime/ci/` (pure, no I/O: schema, GitHub importer, DAG, matrix expansion, `when`, clamp, packing, conclusion rules),
`apps/runtime/src/worker/ci/` (`CiService`, `JobRunner`, stores `runtime_ci_runs` and `runtime_ci_jobs`, publisher), the contracts
(`RuntimeCiRequested`, `RuntimeCiRetried`), a Postgres migration at the end of `RUNTIME_MIGRATIONS`. Layering as AGENTS.md: the worker never
calls a provider (demand rows only), the pure rules live in `libs`, queries live in stores.

## 10. Cost model per job

```
hostMin(job)   = share(job) x ( boot_share + pull_share + restore + run )          share = job cpus / host cpus, from `machine:`
hostMin(run)   = sum over hosts of the minutes the host is held                     what the provider bills (agent37, per minute awake); packing lowers it
cost(run)      = hostMin(run) / 60 x usdPerHostHour                                 the provider's rate for the class (host-providers.md)
reruns, main   = the e2e-suites 12.2 formula, per job
```

- **Attribution vs billing.** The bill is host-minutes (a host is held while any claim lives); the report attributes by `share`. A
  1-CPU lint packed beside seven others is billed one eighth of the host while it runs and carries its share of the boot. The usage
  report shows both so the sum is exact.
- **Order of magnitude, for sizing and not as a price.** The previous provider's (boat, removed 2026-12-04) `large` at list price was about $0.0012 per host-minute, so about $0.00015
  per vCPU-minute; agent37 bills per minute awake, and its rate is read from its price list, not from here. Depot's public Developer plan lists $0.006 per minute beyond the included 2,000 (the runner size behind that figure is
  not on the page read: unverified). The ratio is capacity cost against a retail price: it leaves out the control plane, the registry,
  logs at rest and margin. It says the unit economics are not what blocks this; it says nothing about what to charge (D12).
- **What each lever moves:** selection (6.1) for `tests` jobs; lazy main (7.3); packing; main-scope caches (no download); one PR image
  for every job; `superseded` cancel (the biggest saving in a busy PR: a push every few minutes would otherwise run every job to the end).
- **Ceilings.** `ciMinutesPerDay` per org (the `suiteMinutesPerDay` of e2e-suites 12.3, renamed), `max_host_min` per run, and per job
  `timeout`. A refused run says why and which ceiling, as `MachineMinutesChanged` does today.
- **Usage report and web:** a `ci` line; the run page shows host-minutes and the cost per job (its share).

## 11. Security

### 11.1 Untrusted code, fork PRs

Everything a PR's job runs is PR code: tests, scripts, package lifecycle scripts. A job gets what a PR claim gets today (e2e-suites 13):
sealed-secret placeholders swapped at egress, the environment's approved egress hosts (package registries through the cell's mirror,
never other hosts without an admin), no repo token beyond the claim's download token, no Kodus credential, no LLM token.

GitHub's own history is the argument for the order of operations: `pull_request_target` with a checkout of the PR head ran untrusted code
with the target's token and secrets ("pwn requests"). The mitigation GitHub documents (an unprivileged job builds and saves results; a
privileged `workflow_run` acts on them, and treats the artifacts as untrusted) is the **default and only shape** here: no job ever holds a
GitHub token. Checks, comments and re-run requests are made by the control plane from stored results. There is no privileged workflow to
misconfigure.

Fork PRs: no `secrets`, no approved egress beyond registries, wait for approval (`awaitForkApproval`, `forkPullRequest: true`), and a
fork run never starts in CI mode before it (e2e-suites 13). A "safe to test" label gate is the pattern GitHub calls temporary because a
push after approval races the run; ours approves a **sha**, and a new push needs a new approval.

### 11.2 What a PR may change in the definition

| Field | Source |
|---|---|
| `steps`, `tests.command`, `env`, `needs`, `matrix`, `when`, `cache` keys, `artifacts` | PR head (a PR that edits lint's command expects it to run) |
| `machine` | PR head, clamped to the default branch's maximum per job |
| `secrets`, `egress`, `trust`, `publish`, `emits` allowances, `use: suite` and the suite block, `service` and the compose environment | **Default branch** (S-52). A PR that changes one gets a note in the roll-up: "ci.yaml changed a field that is read from main; the main value ran" |

Rationale: the PR's code already runs in the claim, so its commands add nothing; the fields that widen what the claim can reach or
what leaves it are the ones the clamp protects. This is the one place where this design narrows a decided item (C2).

### 11.3 Provenance, the Tekton Chains idea, scoped

Chains observes finished TaskRuns and PipelineRuns, snapshots them, converts the snapshot to an attestation format (it names `slsa/v1`), signs
with a key the user provides, and stores the result. The point is that the signer watches; the task does not attest to itself.

- **What we attest:** for each job, an in-toto style statement: subject = the digests of its artifacts and of the image it ran in; predicate
  = the source sha, the job definition digest, the PR image digest, the cache scopes read, the cell and cell base release, the claim
  id and the result digest. **Signed by the hub** (a KMS key the cell never sees) **from what the hub observed** (claim, image grant,
  evidence rows), never from what the job wrote.
- **Why it earns its place in a CI:** it makes the required check verifiable (a later reader can ask "was `Kody CI` green for this sha with
  this definition and this image"), and it is the base a release flow would need.
- **What we do not claim:** a SLSA level. Whether hub-signed provenance with a builder that runs untrusted PR code meets the level's
  requirements is a question for a person to answer against the spec; no document of ours says a level until that is done. Not read
  here: the SLSA spec itself (unverified).
- Built late (step 10); a CI with no attestations is still a CI.

### 11.4 Other

- Redaction (S-51) of logs, artifacts and annotations before storage; canaries watched; signed short-lived URLs for downloads.
- Quota abuse: caps in section 5, the org ceiling, a per-org concurrency, and a job that loops is killed at its timeout.
- Data at rest (logs, artifacts, caches) per org, purged by the one `org.purge` (persistent-state D13 pattern), TTLs: logs 30 days,
  artifacts 14, PR caches 7 (proposals).
- Retention of a customer's definitions: `ci.yaml` is read from Git, not stored beyond the run's snapshot of it.

## 12. Failure modes

| Failure | What happens |
|---|---|
| Template missing | Jobs boot from the cell base and build the service cold; a template build is requested; the run says "started without the template" (e2e-suites 14) |
| Host lost mid-job | The job re-runs once on a new host (infra rule); a second loss is `infra`, neutral |
| PR image unavailable | The job is `not_run` with the cause `pr_image_unavailable` (shared-image-store 15), never a cold build behind the customer's back |
| Dependent of a failed job | `skipped` with the reason "needs lint", unless `when: always` |
| `finally` job fails | The run fails (Tekton's rule) |
| Definition invalid | The roll-up fails fast with the schema error and the line, before any host starts |
| Hub or worker restart | The `runtimeCi` workflow resumes; finished jobs are not re-run (results stored as they arrive) |
| Webhook delivered twice | Idempotent by `ciRunId` derived from (environment, PR sha, trigger id) |
| GitHub API refuses a check update | Published again from stored state by the next job boundary (a replay publishes the same result: the publisher's rule today) |

## 13. Migration from a customer's current CI: parity measurement

The Earthly post is the design brief: prospects could not verify a claim without migrating, so none migrated. Here the customer runs
**ours beside theirs on their own pull requests** and reads a number.

1. **Import (day 0).** `kodus ci import` reads `.github/workflows`, writes `.kodus/ci.yaml` as a proposal, and prints the report: jobs
   imported, jobs not (with the step that blocks them), toolchain probes, services to add. Nothing is published to GitHub.
2. **Shadow (weeks 1 to 2).** Every PR runs the imported jobs with `mode: shadow` (never a check on GitHub, never a block; the existing
   `shadow` semantics). The product records, per PR and per job pair (ours, theirs; theirs read from GitHub's check runs on the same
   sha: conclusion, started, completed):

   | Pair | Meaning | Gate |
   |---|---|---|
   | green here, red there | We missed something | **0 unexplained** (each is read by a person) |
   | red here, green there | A false alarm or an environment difference | at most 2% of job pairs |
   | red both, same signature | Agreement | reported |
   | wall time p50, p90 | Speed | p50 at most theirs |
   | their billed runner minutes vs our host-minutes | Cost | at most half |

   Minimum 50 PRs and 7 days; a PR with no pair (they skipped a path filter) is not counted either way.
3. **Cut over.** The customer adds `Kody CI` as a required check beside theirs for two weeks, then removes theirs. Rollback is
   removing ours from required: no data to move.
4. **First customer is us.** Admission limits agent37 to Kodus's org (D1), so the first parity run is the Kodus repository's own
   workflows. That is both the only allowed run and the best dogfood, and its report is the proof a prospect is shown.

## 14. What we deliberately do not do

- **Deploys, releases, publishing to registries, anything with a side effect outside the claim.** A job with raw credentials, a
  signing step, or a push to a package registry is out of scope; the sealed-secret placeholder model cannot serve them, and a mistaken
  classifier re-run of a deploy is worse than no CI. The tool says "not a CI job" when it sees a deploy action.
- A marketplace, JS or Docker actions, a plugin system.
- A new pipeline language to learn: `ci.yaml` is generated; `when:` is closed; no expression engine, no embedded scripting.
- Windows and macOS runners; GPUs; jobs over 60 minutes.
- Persisting a PR's mutated state between jobs by disk (everything crosses jobs by artifact).
- Quarantining or skipping tests in the repository (e2e-suites 9.6 stance): we only stop a flaky one from blocking.
- Replacing the customer's other CI systems' dashboards; we publish to GitHub checks and our own page.
- Hosting self-hosted runners for GitHub's own scheduler (the Blacksmith/Depot product): we do not register as a GitHub runner. That is a
  different product with the whole queue-wait problem; our entry is a check, not a `runs-on` label (D5 covers whether to offer it).

## 15. Build plan (in order; each step starts with a failing test)

1. **Pure CI library `libs/runtime/ci`.** Test first: a `ci.yaml` with a diamond DAG parses and orders; a cycle, an unknown `needs`, 65 matrix
   legs and an `emits` that widens `machine` are refused; matrix `include`/`exclude` expansion gives the exact legs; `when` evaluates
   `success()/failure()/always()` over a stored state table; a failed job skips its dependents and `when: always` does not; the conclusion
   table of 7.2 per row.
2. **The GitHub importer.** Test first, one fixture per row of 3.2: a workflow with `actions/setup-node` and a mismatched toolchain is "not
   imported: toolchain"; a marketplace action blocks only its job; an unknown `${{ }}` is refused; a composite local action is expanded; secrets
   are names only; the result of a second import of an unchanged workflow is byte-identical.
3. **Contracts and persistence.** `RuntimeCiRequested` round-trips; migration adds `runtime_ci_runs`, `runtime_ci_jobs` and the
   `job_id` column of baselines, observations, stats; integration specs against Postgres (idempotency by `ciRunId`, unique per
   (run, job, leg)).
4. **Job claim and `JobRunner`.** Test first against `FakeSuiteEnvironment`: a `steps` job runs its commands in order in `service`, a failing
   step stops the job, `finally` steps run after a failure, a timeout kills then runs `finally` within the grace, a lost host is `infra`
   and re-run once, a log is chunked and redacted across a chunk boundary. Includes the unverified question of 4.1: **a claim brings up only
   `up:` services**, decided against the cell (fake-cell contract spec, then the real cell).
5. **Fleet: packing.** Test first: eight `small` jobs go on one host, a `secrets` job and a no-secrets job of another trust class do not
   share one, a fork and a same-repo PR never share, a `ci:` bound key is served until the last claim ends, fewer hosts than width
   spreads jobs (the e2e-suites 5 rule).
6. **Orchestrator `runtimeCi` workflow.** Test first: the DAG runs in dependency order with stable step ids across a replay, a restart
   does not re-run a finished job, `finally` jobs see `KODUS_NEEDS`, `superseded` cancels the older run's claims and demand, `queue` on the
   default branch keeps order.
7. **Caches.** Test first: a key with restore keys hits in order; a main-scope restore on a template host is a local mount with no
   download (spy on the store); a PR job writes only `pci-<env>-<pr>`; main never reads a PR scope; fork scope isolated; an entry is
   written once; **measure** the restore time of a 2 GB tool cache (metric 3).
8. **`tests` jobs for unit runners.** Test first: a Jest fixture of 12 spec files sharded by stored durations, results parsed from JUnit,
   a flaky spec classified `flaky`, `jest --findRelatedTests` selection on a seeded diff; two test jobs in one environment keep separate baselines.
9. **Classifier for `steps` jobs and lazy main.** Test first: a lint red on both sides with the same signature is `pre_existing`; red only
   on the PR twice is `regression`; a PR re-run pass is `flaky`; main's observation is reused with no host; mass failure at half the jobs.
10. **Publishing.** Test first: the roll-up exists when every job was skipped; a matrix change leaves the job check names stable; more than
    12 jobs checks only `check: true`; a skipped dependent is not `success` in the roll-up unless its reason is `when`; annotations page at 50;
    `merge_group` produces the same two kinds of check on the queue's sha.
11. **Triggers.** Test first: `@kody ci lint` runs lint and its `needs` only; a comment from a non-collaborator is ignored; a schedule fires
    once per cluster (lock) per environment; a duplicate delivery starts nothing.
12. **Provenance (optional).** Test first: a statement lists the image and artifact digests the hub observed, and a job that writes a forged
    statement into its output changes nothing in what the hub signs.
13. **API, web, usage.** CI run page (DAG, state, logs tail, artifacts, "why skipped", cost per job), settings (`ci` on/off per environment,
    gate), the `ci` usage line, the `ciMinutesPerDay` ceiling, the import report screen.
14. **Parity harness** (the shadow of section 13): pair recorder reading GitHub check runs; the report. Test first: a pair table from a
    seeded set of 20 PRs with known disagreements gives the exact matrix; a PR with no theirs is excluded.
15. **Live validation** through the product (the `verify-runtime` flow): the Kodus repository's own workflows imported, shadow for 7 days on the
    dev stack and an agent37 pool for Kodus's org (the live provider test is `agent37-live`, `RUNTIME_AGENT37_LIVE_TEST=1`), section 13's gate read. Customer-shaped repositories: read their data only, no changes.

## 16. Contradictions with decided items (flagged, not overridden)

`docs/runtime/plan-status.md` (a "Decided" table the project's notes mention) is not in this worktree; the decided tables read are
e2e-suites 2 and 18, host-providers 14, persistent-state 9, monorepo-speed "Decided", shared-image-store 7, build-cache 3 and
egress-allowlist (decided 13/11, not re-read). A conflict with a table not read would be missed.

| # | Decided item | Where this touches it | Proposal |
|---|---|---|---|
| C1 | e2e-suites 2: "one engine, two entry points (Run mode, CI mode)"; CI mode = PR side only, a GitHub check, no Kody verdict | CI mode becomes the general path and the suite one job of it; the suite's `suite_ci` column and `RUNTIME_SUITE_CI` become the "ci on" switch | Extends, does not reverse: Run mode is untouched, the suite engine is the same, `suiteRunId` idempotency stops a double run (4.3). Needs the owner to confirm that "CI mode" is the name of the general thing |
| C2 | e2e-suites 3 and S-52: the recipe (and the suite block) is read from the default branch; a PR's edit never applies to that PR | Jobs' commands come from the PR head (6.2, 11.2) | Narrowing: policy fields stay from main (clamp); only commands come from the PR. The suite block stays decided. **Owner decision D2** |
| C3 | host-providers 14.2, 8.2: agent37 admits only Kodus's org; the template step refuses other orgs | CI writes more customer data at rest (logs, artifacts, PR caches) per push | Not reversed. The same `allowOrgs` gate; legal's list grows by logs, artifacts and caches. First parity run is Kodus's own repository |
| C4 | host-providers "a perRun host serves one bound key"; the `suite:` key | New `ci:<org>/<run>/<n>` key and several claims per host | Held: one key, one org, one CI run per host; the packing never crosses them (4.2) |
| C5 | build-cache 3 and 4: "Nothing else pushes" (only the default branch's setup) | PR-scope tool caches are written by PR claims | Same precedent as shared-image-store 7 (a PR writes its own repository that main never reads); S-52 holds because nothing main reads is writable by a PR. Needs `scope` values in the store's grants (`pr-deps`) |
| C6 | e2e-suites 5 and 12: suite timers 60 min total, host `maxRunMinutes` 120, 3 to 6 hosts per suite | A CI run is wider and may be longer | Per-job 60, per-run 120 stand; the width is bounded by `RUNTIME_CI_MAX_HOSTS` (new, default 8). A job over 60 min is not supported (section 5) |
| C7 | e2e-suites 15.1(3): `exec` cannot carry a long command (600 s and 192 KiB per call) | Full logs need more than the `logs` limit of 256 KiB | Same detached wrapper; logs are chunked into `job-log` evidence (7.1) rather than returned by `exec` |
| C8 | e2e-suites D5 and shared-image-store: "do not build a registry just for this" | Registry and image store now exist | No conflict: the PR image and layers are reused; PR-scope tool caches ride the same store |
| C9 | e2e-suites 6.1: coverage is collected only on the baseline | Unit tests would want it too | Same rule (baseline only); the first selection for unit tests is the runner's own related-tests mode (3.4) |
| C10 | Claim consumers (`enums.ts:170`) | New consumer `ci` beside `suite` | See D3 |
| C11 | `apps/runtime/AGENTS.md` metric labels: closed sets only | A job id is free text | The metrics below use `kind`, `outcome`, `class`, never the job id or name; those live in `runtime_ci_jobs` |

## 17. Metrics that prove it

Measured on the seeded fixture repository (a monorepo with a lint, a typecheck, 400 unit tests, a build and the Cypress suite of e2e-suites
16) and on the Kodus repository's own workflows in shadow. No customer data is used.

| Metric | Target | How |
|---|---|---|
| Verdict parity | 0 unexplained "green here, red there"; at most 2% "red here, green there"; over at least 50 PRs | The pair recorder of step 14 against GitHub check runs |
| Wall time to the roll-up | p50 at most the repository's current CI; reported honestly where not | `requestedAt` to roll-up close, vs GitHub's `completed - started` of the same sha |
| Host-minutes per PR | At most half of the customer's billed runner minutes for the same PR | `runtime_claims` of consumer `ci` vs their job durations |
| Cache restore | Main-scope restore p50 under 5 s for a 2 GB cache; a hit rate over 90% on a PR with no lockfile change | `runtime.ci.cache_restore_ms{scope}`, hits over lookups |
| Packing | Eight `small` jobs on one host; boot overhead per job under 10% of its run | host-minutes vs the sum of job minutes |
| Red the PR did not cause | 100% of seeded `pre_existing` and `flaky` jobs do not fail the roll-up; 100% of seeded regressions do | Fixture: 3 regressions, 3 red on main, 3 flaky, 2 infra faults |
| Selection (unit tests) | 0 missed seeded regressions; at least 50% fewer spec-minutes on a small diff | Selected vs full, side by side, as e2e-suites 16 |
| Cancel-superseded saving | Host-minutes of a PR pushed 5 times in 10 min at most 40% of five full runs | Fixture pushes |
| Importer coverage | Share of a repository's jobs imported, with the reason for each that was not | Report; target is a number to publish, not a promise |
| Required-check safety | 0 PRs where the roll-up is absent for a head | Count of heads with a `Kody CI` check |

Events and metrics, closed labels: `runtime.ci.run{mode,outcome}`, `runtime.ci.job{kind,outcome}`, `runtime.ci.classified{class}`,
`runtime.ci.host_minutes{kind,phase}`, `runtime.ci.cache{scope,result}`, `runtime.ci.cancelled{reason}`, `runtime.ci.import{result}`.

## 18. Open decisions (with a recommendation)

| # | Decision | Recommendation |
|---|---|---|
| D1 | Customer orgs on agent37 for CI (legal, data at rest) | Wait for legal; build and prove on Kodus's own org; the AWS `perRun` adapter if a customer is first (the e2e D7 answer, unchanged) |
| D2 | Which definition runs: PR head with clamped policy (6.2) or the default branch only | PR head for commands, clamp for policy. A repository that wants the strict form sets `ci.trust: main` and then the default branch's file runs |
| D3 | Claim consumer: add `ci`, or reuse `suite` for everything | Add `ci`; keep `suite` for the Run stage and tests-engine claims until a later rename. Two consumers cost one migration of labels; one consumer hides a meaning |
| D4 | File name and place: `.kodus/ci.yaml` worker-only (3.1 C) | Yes |
| D5 | Offer a GitHub self-hosted runner mode (`runs-on: kody`) beside the check | Not in v1: a runner label pulls GitHub's queue, Actions semantics and marketplace support into our problem. Revisit only if the parity report says the importer's gap is the blocker |
| D6 | Roll-up name and per-job checks | `Kody CI` plus `Kody CI / <job>`, per-job checks over 12 jobs only on `check: true` |
| D7 | `fail_fast` default | `false`; the classifier needs the whole matrix |
| D8 | Mass-failure threshold for command jobs | Half the jobs of the run in the first pass (a proposal; measure on the fixture) |
| D9 | Selection source for unit tests | Runner-native related-tests mode first; the V8 coverage map for unit tests later and only if the first misses |
| D10 | Per-job check noise cap, log and artifact caps, retention | 12 jobs, 50 MB, 200 MB per job, 30 / 14 / 7 days; proposals until measured |
| D11 | Provenance in v1 | No; step 12 and the SLSA question first |
| D12 | Pricing of CI minutes | Out of this doc. The cost model gives the unit cost, not a price; the owner decides whether CI is metered, included in a plan, or a feature of Runtime |
| D13 | Is Kodus, a code review product, taking on the CI category | The risk the Earthly post names (all CIs look the same; no passionate early adopters) is real. The bet in section 1 only holds if the parity report convinces without a demo. Recommendation: build steps 1 to 6 and 14 as a shadow-only feature, and decide on the rest from the parity numbers of the first two repositories |
| D14 | Rename `RuntimeSuite*` to `RuntimeCi*` | No; commands stay, `RuntimeCiRequested` is added |

## 19. Sources

Read in full or in part by fetch or search on 2026-11-28; a fetch that returned a truncated or partial page is said so. Everything else
is the code and docs of this branch.

- Tekton Pipelines (DAG by `runAfter` and results, `when` with `input`/`operator`/`values`, `matrix` beta, `finally` after all tasks with
  statuses and a failing finally fails the run, `retries`, `onError: continue`, `timeout`; page read to character 100,000 of 104,992):
  https://tekton.dev/docs/pipelines/pipelines/
- Tekton Chains (watches TaskRuns and PipelineRuns, snapshot to a payload such as `slsa/v1`, signs with x509 or KMS keys; SLSA fields and the
  IMAGE_URL hints were not on the page): https://tekton.dev/docs/chains/
- Tekton Triggers (EventListener, TriggerBinding, TriggerTemplate, interceptors): https://tekton.dev/docs/triggers/
- Pipelines-as-Code (index page only: supports GitHub, GitLab, Bitbucket, Forgejo; concurrency, GitOps commands and policy exist as pages; their
  content was not read): https://pipelinesascode.com/docs/
- GitHub Actions workflow syntax (`concurrency` with `group`, `cancel-in-progress`, `queue`; `needs`, `if` evaluated before matrix, `outputs`
  limits 1 MB per job and 50 MB per run; step `timeout-minutes` max 360; `permissions`; read to character 200,000 of 237,191):
  https://docs.github.com/en/actions/writing-workflows/workflow-syntax-for-github-actions
- GitHub matrix (`max-parallel`, `include`, `exclude`, `fail-fast` cancels in-progress and queued, `continue-on-error`; the 256-job limit was
  not on the page, so it is not used here): https://docs.github.com/en/actions/using-jobs/using-a-matrix-for-your-jobs
- GitHub status checks (a skipped job reports success and does not block a required check; Actions creates checks, not statuses):
  https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/collaborating-on-repositories-with-code-quality-features/about-status-checks
- GitHub Security Lab, "Preventing pwn requests": https://securitylab.github.com/resources/github-actions-preventing-pwn-requests/
- Buildkite dynamic pipelines (generator to `pipeline upload`, inserts after the caller, 500 jobs per upload, 4,000 per build, key every step,
  sign pipelines): https://buildkite.com/docs/pipelines/configure/dynamic-pipelines
- Buildkite concurrency (`ordered` and `eager`, retries keep the original `scheduled_at`, `cancel_in_progress` needs a `limit`):
  https://buildkite.com/docs/pipelines/configure/workflows/controlling-concurrency
- Dagger (a DAG of sandboxed functions on one engine; two caches, layers on BuildKit and volumes by Dagger's own mechanism, found by search):
  https://docs.dagger.io/ and https://docs.dagger.io/manuals/developer/cache-volumes
- Earthly CI shutdown, 2023-10-01 (lessons quoted in section 1): https://earthly.dev/blog/shutting-down-earthly-ci/; Earthly Cloud and Satellites
  shutdown 2025-07-16 and the community fork call (search result): https://earthly.dev/blog/shutting-down-earthfiles-cloud/
- Depot runners (one-line `runs-on` change, ephemeral EC2 from a standby pool, cache scoped by repository, $0.006 per minute beyond the
  included minutes, per-second metering): https://depot.dev/docs/github-actions/overview
- Namespace runners (profile name as `runs-on` label, cache volumes shared across runs for a profile, remote builders):
  https://namespace.so/docs/solutions/github-actions
- Blacksmith sticky disks (persistent NVMe volumes, per cache key, evicted after 7 days idle, $0.50 per GB per month, a vendor benchmark of
  about 3 s against about 1m6s for GitHub's cache at 6 GB; vendor claims, and its docs and blog disagree on scope, found by search):
  https://docs.blacksmith.sh/github-actions-runners/sticky-disks
- `nektos/act` unsupported functionality (services, `concurrency`, `run-name`; not completely compatible, found by search):
  https://nektosact.com/not_supported.html
- Not read: the SLSA specification; GitHub's documentation of cache scope across branches (the fetch answered 404); Namespace, Blacksmith
  and Depot start-up times (not on the pages read).
