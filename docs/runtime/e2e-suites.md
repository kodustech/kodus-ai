# E2E suites: run the repository's own end-to-end tests (2026-11-23)

> Status (checked against code 2026-11-28): implemented. The suite engine, queue, lazy baseline, selection, re-push, classifier, publisher, routes and screens are built (apps/runtime/src/worker/suite, libs/runtime/suite); not built: a page for a CI-mode suite run, live validation on a customer-shaped repository; the old "design, no code" header was stale.

Written from the code of this branch (base `f403b520a`). A line marked "unverified" was not
run or not read to the end. Terms are in [glossary.md](glossary.md). Related: [host-providers.md](host-providers.md)
(perRun hosts, templates), [incremental-pr-side.md](incremental-pr-side.md) (on hold), [kept-checks.md](kept-checks.md),
[monorepo-speed-and-targeting.md](monorepo-speed-and-targeting.md), [usage-report.md](usage-report.md).

## 1. Problem and numbers

Kody Runtime boots the main and the PR side of an environment and runs probes Kody plans (`run-orchestrator.ts`),
kept checks and intent probes. It has no mode that runs **the repository's own end-to-end suite**. A customer
monorepo (Firebase functions, Vue/Quasar dashboard, Cypress e2e in 3 shards) runs it on a CI provider today:

| Measure | Value |
|---|---|
| CI median wall time | 18 min |
| Prep (install + build) | 7.1 min, per shard |
| Cypress | about 10 min, 3 shards in parallel, 8 vCPU each |
| Machine time | about 50 machine-min per PR run (3 x 17.1) |
| Cost target here | about 40 host-min per PR run on an agent37 host, billed per minute awake (the rate is agent37's price list; the figure here is host-minutes), plus a few minutes of re-runs |

Two things make the suite different from a Kody Run: it is **long** (10 to 20 min of one command, not seconds of
probes), and it is **noisy** (a red suite on a PR is often not the PR's fault). The feature is therefore a runner plus
a classifier that says whose fault each red spec is, so that the PR author sees only what the PR broke.

## 2. The decided shape (the owner's decisions, not reopened)

1. **Main baseline once per main commit**, results stored per (environment, main sha); every PR on that base reuses it.
2. **On a PR only the PR side runs the suite**, sharded across agent37 hosts started from the environment template.
3. **Only specs that failed on the PR are re-run**, on main and on the PR again, to classify each failure.
4. **One engine, two entry points**: Run mode (a Kody verdict) and CI mode (a GitHub check, no Kody verdict).

Everything below is inside these four.

**Changed 2026-11-27 (the owner, after sorry-cypress, Cypress Cloud and GitLab).** Two items above no longer hold as written, and
the sections they touch say so where they were found:

- Decision 1 ("main baseline once per main commit") became the **lazy baseline** (7.2): main runs only the specs a PR failed,
  and a full run only when the suite digest or the coverage map needs refreshing, or when the cadence is over. 2.1 steps 2 to 5,
  the "baseline per main commit" cost lines in 12.2 and the metric "Baseline reuse" describe the old rule.
- "There is no scheduler beyond this" (6, item 6) became the **dynamic queue** (6.2).

Decision 3 (re-run failed specs on main and on the PR) and the classifier are unchanged; the lazy baseline only changes where
main's side of a re-run comes from.

### 2.1 Step by step: a main commit

1. A commit lands on the default branch. The push re-runs the environment's setup by itself
   (`github webhook -> runtime.default_branch_push.observed -> RuntimeDefaultBranchPushSetup`; fork-from-checkpoint.md
   R6): only the default branch of a repository in an environment, coalesced per environment, at most
   `API_RUNTIME_PUSH_SETUP_DAILY_LIMIT` (12) setups per environment per UTC day, spread over it (one per 24 h / limit after
   the latest setup; the newest commit waits as pending), GitHub only today; a manual "Set up again" still works when the
   day is spent. The setup runs and bakes; the template rebuild pass finds a
   template key no template holds (the recipe and the build inputs: lockfiles, manifests, Dockerfiles; the commit's own
   digest for a multi-repository environment or when the inputs could not be read, `bake-probe.ts`, host-providers.md
   8.2.2) and builds the environment template (`TemplateBuildTrigger.onSetupFinished`). A main commit that changes only app
   source keeps the template, and `TemplateBuildTrigger.onMainKept` asks for its baseline all the same.
2. When the template turns `ready` (`runtime_env_templates`), the trigger also enqueues a **baseline suite run** for
   `(environment, template sha)`: a `SuiteRequested{kind: baseline}` command on the outbox.
3. The engine plans shards from stored durations (section 6), asks the fleet for N perRun hosts, one per shard, all
   from the template. **When the template was built at this commit no build is needed**: the template is main, built. Prep
   is the host boot (10 to 20 s, proven live) plus services up from the bake. When the template is behind (a source-only
   push kept it), each host builds the commit over the template's cache: slower than a bake boot, bounded by the freshness
   bound (host-providers.md 8.2.2).
4. Each shard runs its specs; the engine stores the per-spec results as the baseline for that main sha (section 7) and
   updates per-spec durations. Failures on main are recorded as such (`baseline_failed`), never re-run here.
5. Coalescing: at most one baseline queued per environment. A newer main sha replaces a queued, not started one; a
   started one finishes. Baselines of skipped shas do not exist, and section 8.4 says what a PR does then.
   A request ends in a state with a reason, never silently: `started` (its run exists), `superseded` (a newer main sha
   replaced it while queued) or `skipped` with `no_suite` (the recipe at its commit declares no suite with a baseline; the
   product finds that and sends `runtime.suite.baseline_skipped`, the worker ends the row). The environment page says
   which: waiting for the main template, queued, running, no suite at that commit, or replaced by a newer commit.

### 2.2 Step by step: a PR

1. A PR event (or `@kody runtime`, or CI mode's trigger) creates a `SuiteRun{mode, prSha, mergeBase}`.
2. The engine selects the specs the change can reach (section 6.1, whole suite when the safety net says so) and plans
   shards from their stored durations.
3. The fleet starts N perRun hosts from the template (bound key per shard, section 5). Each host boots, the cell
   registers, and the shard **builds the PR side** (the template holds main's build, the PR needs its own; section 15.1
   says what this costs and what contradicts the shape).
4. Each shard runs its spec list. Results stream to the engine per spec as they finish.
5. When all shards end (or a cap trips), the failed specs are collected. If there are none: done, green.
6. **Re-run** (section 9): the failed specs run again on the PR (on the shard host that already holds the PR build,
   no new build) **and** on main (one host from the template, no build), in parallel.
7. The classifier labels each failure `regression`, `pre_existing`, `flaky`, `infra` or `unclassified`.
8. The result publishes (section 10): its own check always (the Run's verdict never carries it, 10.2).

## 3. How the suite is declared

A new optional block in `.kodus/workspace.yaml`. `RecipeSchema` is a `z.strictObject` (`libs/runtime/protocol/recipe.ts:165`),
so the block needs a schema change, and the Go cell must accept the key (`RECIPE_UNAPPLIED_KEYS`, line 246, is held to the
cell's own list by the recipe contract). The cell does not act on `suite`; the worker does, so it goes in the cell's
"known, ignored by the cell" list, not in `unapplied`.

```yaml
suite:
  runner: cypress                 # cypress | playwright
  command: npx cypress run --browser chrome --spec "{specs}"   # {specs}: comma list the engine fills
  cwd: apps/dashboard
  specs: "cypress/e2e/**/*.cy.ts" # glob, relative to cwd; the engine lists it at the PR sha
  shards: 3                       # a cost ceiling, honored only in a recipe committed in the repository (see below); the engine may use fewer
  service: e2e                    # compose service the command runs in (it has node and the browser), or `image:`
  timeout: { shard: 25m, spec: 5m, total: 40m }
  env: { BASE_URL: "http://web:3000" }   # plain values only; secrets stay in the environment's sealed secrets
  results: { junit: "results/*.xml", artifacts: ["cypress/screenshots", "cypress/videos"] }
  baseline: true                  # false: no main baseline run (CI mode only repositories)
  pr_selection:                   # optional: a PR runs only these specs (section 6.3)
    header_lines: 12              # default 12
    always: { tag: tier, value: critical }
    areas: { file: e2e/areas.json, tag: domain, when: { tag: tier, value: daily } }   # root: the map's globs' directory (default: repo root)
  batch:                          # optional (section 6.4): how specs are handed to the runner; default automatic
    specs: 4                      # at most 4 spec files per runner command (1..50)
    target: 3m                    # about 3 minutes of measured work per command (30s..30m)
  fail_fast: true                 # default true
```

**Progressive configuration.** Only `runner`, `command` and `specs` are required (plus `results.junit` for a `custom`
runner). Everything else is automatic until a team sets it: the hosts and the batches are sized from measured spec and
runner start times, the timeouts have defaults, the gate is lenient. The same block, read by the same `parseRecipe`, is
accepted from every recipe source: the repository's `.kodus/workspace.runtime.yaml` or `.kodus/workspace.yaml`, a recipe
saved in Kodus (Cloud, or a Git configuration repository, origin `submitted`), and one Kodus inferred or Kody wrote; in a
multi-repo environment it is the environment's one recipe and runs in the primary repository. The tuning keys
(`shards`, `batch`) apply only where a person wrote them (committed or saved); a generated recipe leaves them to the engine,
so nothing a model or an inference wrote sets a customer's cost ceiling. Settings, Flows shows which applies ("Maximum
hosts per run", "Specs per runner command", "Configured in"), the measured suggestions (section 6.4), and, for an
environment with no suite yet, a guide: the CI inference first, then a minimal block per runner with the optional keys.

`suite.shards` is the customer's cost ceiling for a committed recipe or one explicitly submitted to Kodus.
A generated recipe (`authored` or `inferred`) never sets it. The inference does not write it (a CI matrix
entry is a runner, not a Runtime host) and a value found there is ignored, so the limit of the suite (`SUITE_LIMITS.shards`, 24) is the
ceiling and the engine sizes the shards from the measured wall time (section 6). The worker (`suiteConfigOf`) and the product
(`suiteOfRecipeAt`, one download token per shard) both apply `suiteShardCeiling` (`libs/runtime/protocol/recipe.ts`), so they agree.

Rules:

- `command` may not contain `--record`, `--parallel` or a record key: those need Cypress Cloud, and its secret is not
  given to a shard. The engine strips them and says so in the setup summary.
- `{specs}` is mandatory for Cypress; Playwright takes `{specs}` as positional files (`--shard` is a fallback, section 6).
- Every value is bounded (`RECIPE_LIMITS` style): 16 env entries, 8 artifact paths, a command of 1 KiB.
- **Derived, then editable.** The recipe author already reads the repo's e2e workflow (`recipe-author/ci-evidence.ts`):
  job names, run commands (cut to 140 chars, 10 per job), env var NAMES, never values (`ci-evidence.ts:21-24`). Today
  it returns a text summary capped at 4096 chars. It must also return a structured `suiteCandidate`: the runner
  (regex on `cypress|playwright` already in `BOOTS_APP`, line 28), the command with the Cloud flags and expressions
  removed, the matrix size (`strategy.matrix` or the `--parallel` group count; evidence only, the block never carries `shards`: a CI runner is not a Runtime host and the engine sizes the shards itself), the spec glob (from
  `cypress.config.*` / `playwright.config.*` read as facts, not executed) and the env names. The author writes the
  block with `origin: inferred` like an inferred recipe; the user edits it in the recipe editor, and the web shows
  which keys were inferred. If nothing is certain the block is absent and the feature is off (no guess).
- Suite changes on a PR's recipe never apply to that PR: the recipe is read from the default branch (S-52), as today.
- **Where the block is read.** An explicitly submitted suite booted at this commit takes precedence, including when tracking
  the primary default branch YAML. Otherwise the first committed recipe decides, a suite or none. With none committed, the
  recipe the environment booted at the main commit decides the same way (Kody's or Kodus's, recorded on the setup;
  `suite-recipe.ts` `environmentRecipeAt`): the Runs already boot it, so a customer has e2e from the first pull
  request instead of after a commit of `.kodus/`. The command carries `suiteSource`, and the check says when the suite
  ran from a setup file the repository does not have yet, with the link to review and add it.

## 4. Where it runs

**perRun agent37 hosts from the environment template**, one host per shard, of the pool's class (agent37 sizes are 4x16, 4x32 and 8x64 vCPU x GB; disk 20 to 100 GB; the earlier design assumed 8 vCPU, 16 GB, 111 GB, on the previous provider, boat, removed 2026-12-04). A host boots in 10 to 20 s with main's build ready (`host-providers.md` 8.2).

- **Browser.** The cell's `BrowserRunner` is a separate gVisor container for Kody's probes: 1 GB, up to 4 CPUs, no mounts, job
  in on stdin, artifacts out as a tar (`dockergvisor/browser.go:20-39`). It cannot run Cypress: the suite needs the repo,
  its node_modules, a browser with a display, and the app network. The suite runs **inside the claim's compose network**
  in the recipe's `service` (the customer's own e2e image or a service that has Cypress and Chrome; Xvfb is
  `cypress/included`'s own entry). The recipe author adds that service from the CI workflow when it is missing
  (`image: cypress/included@sha256:...`, pinned by digest like the browser runner image, `CheckBrowserImage`).
  **Built:** the command, its polls, its kill and the result, artifact and coverage reads run in the named
  service's container (`exec.service`, hello feature `execService`, docker-gvisor only). A cell without the feature
  makes the shard `infra` (`service_unsupported`), and a service the project does not run is an error of the exec, never
  another container. `suite.cwd` is relative to that container's working directory (the Go driver joins it to the target's workdir and refuses a path that leaves it; the shard's scripts `cd` into it from there).
  **`image:` is not built:** the engine does not turn an image into a compose service (the cell composes only the
  environment's own compose file, sandboxed and verified, and the suite service needs the checkout mounted); the recipe
  validator refuses `suite.image` with the message to add the image as a service of the compose file and name it with
  `suite.service`.
  **The recipe author writes the service (built):** for a Cypress suite in the CI evidence, Kody adds a compose service
  `e2e` built from `.kodus/Dockerfile.e2e` (`FROM cypress/included:<the lockfile's cypress version>`, the dependency
  install with `CYPRESS_INSTALL_BINARY=0`, `COPY . .`), and Kodus names it in the suite block (`suite.service: e2e`,
  `authored-dockerfile-e2e.ts` `suiteServiceOf`). A CI runs every service on one runner, so a repository's Cypress
  config, its Cypress env and the URLs its front end bundles say `localhost` (kr-mono: `http://localhost:3000`,
  `http://localhost:9099`). Kodus makes the suite container answer localhost the same way: it replaces the image's own
  `cypress run` entrypoint with a plain Node forwarder (`addLocalhostForward`) that listens on `127.0.0.1:<port>` for
  each port the recipe exposes and pipes it to the service that owns it, and keeps the container running for the
  engine's exec calls. Only exposed ports are forwarded, so the recipe exposes every service the tests reach.
- **The forward gate (built, unit-tested, not proven live).** The forwarder accepts a connection first and closes it when the
  service does not answer, so a dead service shows in the runner as `ECONNRESET` on `127.0.0.1`, spec after spec at 0 ms.
  Before a shard's command starts, the engine probes every forwarded port from the suite container (`suite-forward.ts`:
  `probeCommand`, a Node script that connects to `127.0.0.1:<port>` and to the service itself, 3 s each) and waits for all
  of them, polling every 5 s up to 90 s (`FORWARD_WAIT_MS`) or the suite's deadline (`SuiteEngine.forwardGate`). A port
  still down: the shard's specs are `infra`, cause `forward_down: <ports> did not answer from the suite container`, and the
  cause is kept for every later command on that claim. While the command runs, a spec whose every failed test failed on a
  reset, refused or timed-out (`cy.request()` waited, no answer) request to `127.0.0.1` (`isForwardReset`) is only a suspicion: the engine probes the ports, and when one is
  down it aborts the command and leaves the spec and the rest `infra`. A probe that cannot tell (no node, no answer) changes
  nothing: the suite runs as before. The ports come from the claim's `expose` list without the suite's own service. Where Kodus's forwarder is installed the probe asks `127.0.0.1:<port>` and then the service, as above, for the pre-shard gate and the mid-run suspicion alike. Where it is not (`LOCALHOST_FORWARD_PATH` missing: a suite service that forwards a few ports itself, for instance with socat) the probe prints `mode direct`, and the engine (`ctx.direct`) changes two things. There is **no pre-shard gate**: a service may bind a port only inside its own container (an emulator hub on 4400), so a port no test reaches on localhost must not gate the shard. The **mid-run probe** still starts only from `isForwardReset`, never touches `127.0.0.1`, and asks only the targets whose port appears in the failed tests' `127.0.0.1:<port>` URLs (`loopbackPortsOf`), as `<service>:<port>` (`down <service>:<port>`); if none of those ports is a forward target the spec stays a plain failure. A port exposed by two services is a target of the first one listed only. Same `forward_down` cause both ways (dev 2026-11-30: probing `127.0.0.1` in the socat recipe lost all 74 specs on 4400 and 5432; probing nothing then let the app's emulators die mid-suite and 54 of 74 specs failed on `cy.request()` to `127.0.0.1:5001` and `:9099` as test failures). Built and unit-tested, not proven live.
  **Diagnostics of a service found down (built, unit-tested, not proven live).** When the probe confirms a service down, the engine runs one read-only exec in that service's container (`suite-forward.ts` `DIAGNOSTICS_COMMAND`, 10 s timeout, once per claim per service, in parallel when several are down): cgroup v2 `memory.current`, `memory.max`, `memory.events` (`oom`, `oom_kill`) and the five biggest processes by RSS as pid, RSS in KiB, elapsed seconds and command name only (no arguments, no environment, no file contents). The numbers are stored with the shard (`runtime_suite_shards.diagnostics`, jsonb list keyed by claim and service so a replayed write appends nothing, migration 68) and logged as one `suite.service_down` line. A failed read or write degrades (`suite_forward_diagnostics`) and never changes the verdict. A read that cannot happen (the exec unanswered, non-zero, throwing, or printing nothing) stores a marker `{service, unreadable: <reason word>}` in the same list instead of nothing, and a shard with no row (the fresh or main host) gets an empty row first, so the record is never dropped. The `environment_down` stop runs the same probe and `diagnoseDown` before it stops (a marker `environment_down` with `no_target`, `probe_failed` or `answering` when it cannot name a service), and `isForwardReset` is `isEnvironmentFailure` (one matcher, a parity spec holds it), so the two detectors classify every message alike. The suite reader returns each shard's diagnostics, the Run suite view lists them as `servicesDown`, and the Run page shows them under "Service problems".

  **The cell's workload report, whatever the specs failed on.** A suite's shard has the claim's `workload_state` rows (`runtime_claim_blockers`: a service the kernel OOM-killed, one that exited or restarted, the cgroup's `oom_kill` count moving) attached when it ends (`recordWorkload`), and the claims of the re-runs and the fresh or main host when the run ends, not only when every failed spec is a connection reset. Each service gets one `diagnostics` entry (`reported: true`, `cause` = `signature: message` lines, at most 8 of 240 characters; `claim` for the cgroup's own count) and a `suite.workload_state` line; a claim whose down-service diagnostics already carry the rows adds nothing. The page prints them as `app on shard 0: <message>`. A Run's projection carries the same rows as `workloadStates` (`side`, `signature`, `message`), read by the worker from the hub's rows when the Run ends (`claims:release` step), so the API needs no read of `runtime_claim_blockers`.
- **Java and emulators** (Firebase emulators, the customer's functions) are already services of the environment; the
  suite shard boots the same compose project the Run's PR side boots.
- **Memory.** Chrome plus the app plus emulators on 16 GB: the same load as one CI shard on 8 vCPU. Unverified on
  agent37; the first fixture run measures it (section 16).
- **Process control.** `exec` caps `timeoutMs` at 600,000 (`protocol/messages.ts:27`, `protocol/sandbox.ts:54`) and
  returns 192 KiB of stdout per call (`sandbox.md:174`). A 10 to 25 min suite does not fit one exec. The engine starts
  the command **detached** in the service (`exec` of a wrapper that backgrounds it, writing results to a file), then
  polls with short execs (tail of the log, list of finished spec result files, one per spec). This needs no protocol
  change; a first-class `exec.start`/`exec.poll` is the better end state (open decision D3).
- **Claim.** A suite shard acquires a claim with a new consumer `suite` (`CLAIM_CONSUMERS`, `enums.ts:167`), side `pr`
  (or `base` for baseline and main re-runs). It is a Run-like claim: same lease renewal, same egress policy, same
  secret injection, same reaper. It is not a `runtime` consumer, so it never produces probes and the sandbox rules do
  not apply.

## 5. Fleet

- A perRun host serves one bound key (`run:<org>/<run>` or `template:<org>/<env>`, `candidate-pools.ts:43-46`). A suite
  shard gets `suite:<org>/<suiteRunId>/<shard>`, with the same one-to-one host lifecycle (`runPerRunHost`,
  `per-run-host.ts:105`). A demand row per shard (`runtime_pool_demand`), N rows per suite run, so N hosts start in
  parallel. The shard host is kept for the re-run (step 6 of 2.2) and ends with the suite run. A demand row lives 120 s:
  the engine asks again every 45 s while it waits for the hosts and while a shard's acquire is out, which the hub holds
  for the whole PR build when the shard waits for the PR image (`keepDemandWhileWaiting`). Without it the fleet ends the
  hosts as served two minutes after they came (dev 2026-11-30: the acquires then went to cells that were gone).
- **Extra hosts of a run (built).** Beside the plan's shards `0..N-1` a suite run has at most two more hosts, both demand rows of the same run so `PgSuiteDemand.status` and `end` cover them: shard index 62, the fresh host an infra or unrun spec is retried on (PR side), and shard index 63, the template host of the main re-run (`base` side at the template's sha). The main host's bound key is therefore `suite:<org>/<suiteRun>/63`, not `template:<org>/<env>` (that key serves only the template's own setup and takes nothing else); the fleet makes the host from the environment's template because it resolves a template by environment whatever the bound key.
- **Template.** `TemplateResolver.resolve` returns the environment's ready template; without one the host boots from
  the cell base and the shard builds cold (section 12). The demand also triggers a template build
  (`TemplateBuildTrigger.onDemand`, `template-trigger.ts:34`), so the next suite run is warm.
- **Rate and capacity.** agent37 has no fee per start and no starts quota; its account limit is the total memory awake at once
  (`memory_limit_gb`, raised by top-ups), which 3 to 6 hosts of one class can reach. The limits that matter are the pool `max` and that memory: a suite run asks for N
  hosts at once, so the engine asks for `min(shards, pool headroom)` and spreads the specs over what it got (more
  specs per shard), never waits for a missing shard.
- **Caps.** `perRun.maxRunMinutes` is 120 and the dead-man `ttlSeconds` 7200, extended every 5 min while demand lives
  (`host-providers.md` §7.0); the suite's own caps are below 120 (section 12).
- **Admission.** An agent37 pool admits every org the product admits (release track and plan); `admission.allowOrgs`
  (`host-providers.md` 8.2) optionally restricts it to named orgs.

## 6. Spec distribution

The product reads main's spec files and their sizes from the repository's tree at the main commit (one Git API call,
`mainSpecsOfTree`: under `cwd`, matched against `suite.specs`, never `node_modules`) and sends them in the command
(`mainSpecs`); the PR's added and removed specs go on top (`specListOf`). No host boots to list them: on an environment
with no ready template that host would build main cold only to read file names. A platform with no tree, a Git API that
fails, or more than 5,000 matches leave `mainSpecs` out, and a listing host lists them as before (`TemplateSpecLister`).
The engine then splits them:

1. **Durations.** `runtime_suite_spec_stats(environment, spec) -> {p50Ms, lastMs, samples, lastSeenSha}`, an
   exponential average of the last 10 runs, updated by every baseline and PR run. A passed and a failed spec both update it (a
   failing spec costs its shard its wall time, about 3 minutes against 45 seconds for a passing one in a measured Cypress
   suite, and a plan that never saw it sizes shards far too light); a skipped spec does not, and a spec that never ran
   (`not_run`, `infra`) is never recorded. The stored time is **the wall time a spec costs a shard**, not the duration the
   runner reports: a runner that starts per spec (Cypress opens its browser for each one, 50 s or more under gVisor) does
   not count that start in its own duration, and a plan from reported durations sizes shards at half what they take.
   When a run ends the engine takes each shard's wall time (claim ready to its last result), subtracts the durations the
   shard reported and shares the rest among the specs that reported (`perSpecOverheadMs`); a passed or failed spec is stored at
   its duration plus that overhead (the first spec included; a spec
   from the fresh host, or from a shard with nothing to measure, takes the average of the measured shards).
2. **Balance.** Longest-processing-time-first onto N bins: sort specs by `p50Ms` descending, put each in the lightest
   bin. A spec with no stat gets the average of the known ones (the rule `cypress-split` uses for new specs, source
   below). Without any stat (first run), split by file size in bytes, round-robin in sorted order; the first run
   writes the stats.
3. **Shard count.** `N = clamp(ceil(totalMs / targetShardMs), 1, suite.shards, pool headroom)` with `targetShardMs` of
   8 min: a small suite is not spread over 3 hosts that each pay a PR build. The target is cut to 80% of the shard cap
   and, in Run mode, of the time left to the Run's deadline (`shardTargetMs`), so a plan never gives a shard more work
   than it may use; `suite.shards` (committed recipes only) stays the ceiling, and a suite that does not fit even there is the recipe's to widen. The pool headroom is also cut to the org's fair share of the pool (`PlacementSuiteDemand.fairShare`: the pool's `maxHosts` split between this org and the other orgs with open demand on it, less the org's own open demand outside this run, at least 1; alone on the pool, the whole pool), so one org's suites cannot hold every host while other orgs' Runs wait.
   With measured startup, the dynamic queue tries smaller shard counts until every host can take a batch under the actual pull policy. Coverage takes one spec per pull.
6. **A shard that boots late.** A shard's specs are `pending` until its command starts. A shard that has finished its own
   specs takes half of the pending specs (every other one, longest first) and runs them in its claim, which holds the PR
   build, while its cap and the Run's deadline leave time; the late shard then runs what is left, and when siblings took
   all of it its claim is not waited for (it is released when it comes up). A shard whose claim is refused leaves its
   specs pending the same way; what nobody takes is `infra` (fresh host) or `not_run`. The plan stored in the run is
   rewritten to who ran what. This was the whole scheduler: a shard that has started keeps its list. **Superseded by the
   dynamic queue (6.2)** wherever the queue store is wired; the fixed plan with this rule remains only as the engine's
   fallback when it is not (its own engine tests).
4. **Playwright.** The engine passes explicit files, the same as Cypress. `--shard=i/n` is only the fallback when the
   spec list cannot be listed; without `fullyParallel` it shards per file, so uneven files give uneven shards
   ([Playwright sharding](https://playwright.dev/docs/test-sharding)).
5. The plan is stored in the suite run (`shards[i].specs[]`), so a re-run of a shard uses the same list.

### 6.2 The dynamic queue (decided 2026-11-27)

A fixed plan is only as good as the stored durations: one spec that grew, or one host that boots slowly, makes its shard the
tail of the run. sorry-cypress hands out the next spec by a conditional update (`claimedAt: null`) and re-queues the specs
of a machine that died; Cypress Cloud orders by estimated duration, longest first; GitLab's parallel `knapsack` keeps a
fixed split but re-balances from the last timings. The engine takes the first two.

- **The queue.** `runtime_suite_queue` (migration 64), one row per spec of a suite run: `priority` (0 red on the previous
  push, 1 covers the diff, 2 the rest: the risk-first order of 6.1 now orders the queue), `weight` (the stored
  `p50Ms` from `runtime_suite_spec_stats`, longest first; the file size when nothing is stored), `est_ms`, `state`
  (`queued | claimed | done | abandoned`), `claimed_by`, `attempts`, `lease_expires_at`. Pure rules in `libs/runtime/suite/queue.ts`.
- **Start.** The first pass starts once the first shard's host is up; each other shard joins with its own host as it comes, while
  specs are still queued. Waiting for every asked host held the ones that came idle (dev 2026-12-09: 19 hosts for 8 min).
- **A pull.** The first pass seeds the queue with every spec and starts one command per pull in each shard's claim. A pull
  is one statement: the head of the queue is locked `FOR UPDATE SKIP LOCKED` and updated to `claimed` only while it is still
  `queued`, so **concurrent pulls never hand one spec to two shards** (integration spec, 10 shards pulling 60 specs at once).
  It takes specs until their estimates add up to the pull's size (a long spec goes alone). With a measured shard start the size is
  the shard's share of the run (`pullSize` in `queue.ts`), in two pulls: the first pull's start holds the app's boot, a later one
  only the runner's (Cypress under runc about 10 s, dev 2026-12-11), and one pull per shard let a slow host hold half its share
  while its siblings sat idle. The later start is measured (`:pull-start` in the spec stats); a share whose later start costs more
  than a quarter of it, or under 2 min, is taken in one pull (at least 180 s). Without a shard start: 180 s, at most 8.
  Cypress and Playwright still get explicit spec files, so nothing changes in the command.
- **Until empty.** A shard pulls again when its batch ends. With nothing queued and claims still held by siblings it waits
  (5 s) and looks again: that is how a sibling's expired claim is picked up. A shard whose claim is still booting when the
  queue empties is not waited for (the rule of 6.6, kept).
- **Leases.** A claim is a lease of 3 min, renewed at every poll of the shard's command. A lapsed lease sends the spec back
  to `queued` (any shard's pull checks first), at most twice per spec (`attempts`); past that it is `abandoned` and the
  engine reports it `infra`, for the fresh host of 9.2 as before. A shard whose runner crashed twice or whose host was lost
  gives its unfinished specs back at once (no wait for the lease) and stops pulling: a host that failed is not trusted with the rest.
- **The last pulls run twice.** Once the queue is empty, the idle shard kept for lost work and up to two other clean ones
  (`QUEUE_TAIL_HELPERS`) look at the pulls still running. One past half its specs' stored times (`pullDueMs`) is run by an idle
  shard too, from its last spec back (`helpOverdue`, log `suite.pull_overdue`): each spec takes the result that comes first, and
  both commands stop once every spec has one. The first host is never stopped earlier, so a spec that is slow everywhere loses
  nothing. An idle shard is given back once every pull has its helper. Without this, one host whose CPU the provider gave to others
  held 15 of 109 runs 45 to 280 s past their other hosts (dev 2026-12-23). Cypress in CI mode only, and only specs with a stored time.
- **A spec the runner left out.** A pull whose command ended on its own, in a run where some host reported specs, but with no
  result read for one spec, sends that spec back to the queue (`release`, spending an attempt) and keeps pulling: a living shard
  runs it in about a minute, where the fresh host of 9.2 took a boot and a build (dev 2026-12-11: one such spec held a green
  run 6 min past its shards). Past its attempts it stays `not_run`, for the fresh host as before (`giveBackUnreported`).
- **Unrun specs keep their planned shard.** A spec no shard ever held (none could start) is recorded on the shard the plan gave it (`spreadOnto`, by stored durations, else size), not on shard 0, so the stored plan keeps the spread the run asked for.
- **The spec cap** (`suite.timeout.spec`, recipe only; absent means no cap). A pull of n specs may run at most n times the cap
  (`batchCapMs`). It counts only when the command itself timed out at that cap (`DetachedOutcome` `timeout`): a runner that
  exited on its own, a gate wait or a crash retry never makes a spec stuck. Then the runner's first unreported spec is the one that
  held the shard (`splitAtCap`): it is `not_run` with the cause `spec_timeout` ("a spec ran past its time cap and was stopped"; not a
  platform cause, since a hang can be the PR's own) and gets no fresh host. **Decision open to the product owner:** it stays
  `not_run` (neutral), not `failed`, for now. For Cypress the specs after it never started and go back to the queue (`giveBack`,
  which returns the attempt too, so being returned costs none of the two); they may be pulled again by the same shard, not only by
  another. Playwright runs specs in parallel and names no culprit: every unreported spec goes back through `release`, so each spends
  its attempt and a spec that
  hangs again ends at `QUEUE_MAX_ATTEMPTS` (2), then `abandoned` (infra, for the fresh host). That Cypress takes a batch's specs in the order given is assumed
  from its CLI and **not verified live**. The stop is TERM to the process tree, five seconds, KILL to the tree as it is then (children forked meanwhile included), then a look. The tree is read with `pgrep -P`, else from `/proc` (busybox, slim images); with neither it kills the main process and reports a survivor. Nothing is killed once the command's `exit` file exists (pid reuse). **The kill reaches every process the suite command started, background services a recipe's command launches included**; a recipe whose command starts services the next pull needs must start them outside the suite command. Then:
  when anything of the tree still runs (or the kill went unanswered) the shard pulls no more on that claim, so a second runner never
  starts beside the first. Measured on the dev VM (Run 0b0e9ada): a lone spec the stats put at 114 s held
  shard 0 for 547 s (its result reported 163 s; its file landed only when the spec ended, found by the 30 s poll within 1 s), 14% of
  the shard's window; with `timeout: { spec: 300 }` it is stopped at 300 s.
- **Shard count is a ceiling, not a goal.** `suite.shards` (committed by the customer) and the command's tokens are hard
  ceilings the engine never raises; under them N is `ceil(total / target)`. 74 specs at a stored 3,133 s (avg 43 s a spec, wall) need
  three shards that are ready within ~6 min of the suite's start; shards ready at +10, +15 and +18 min left 63 shard-minutes for 52 of work.
- **Unchanged.** Results are stored per spec and phase as before; the stored plan is rewritten to who ran what; the
  re-run, classifier, fail fast (the rest of the queue is `not_run`), artifacts, stats and caps do not know the queue exists.
  A baseline with coverage pulls one spec at a time (never two against a service). A workflow step that runs again reads
  back the stored results of specs its earlier attempt finished (they are not pulled twice).
- **What it costs.** One extra command start per pull instead of one per shard (about 50 s per Cypress spec under gVisor
  is the browser start, not the command; measured on the fixture in the build plan's step 20, not yet).

### 6.4 Recipe tuning and measured suggestions (built 2026-12-18, unit and Postgres integration tests; not proven live)

- **Runner capabilities.** The engine schedules by `RUNNER_CAPABILITIES` (`libs/runtime/suite/runners.ts`), never by the
  runner's name: how `{specs}` is joined, whether the runner takes a command's files in order (a pull stopped at its spec
  cap then names the spec that held it and returns the rest without spending an attempt), whether it writes a result only
  when a spec ends (a CI pull near the shard cap is bounded), and whether the deployment's short batches apply. Cypress has
  all four; Playwright and `custom` none, the conservative answers: every unreported spec of a capped pull spends its
  attempt and nothing is named stuck.
- **`suite.batch`.** `withBatchOverride` replaces what the recipe names in the pull size the engine would use (`pullSize`,
  or the queue's defaults before anything is measured), and `queuePlan` plans the shard count with the same sizes, so the
  hosts asked are the ones its batches can feed. `batch.specs` holds from the first run: an unmeasured spec then weighs
  nothing against the target (`batchSize` `unknownMs`, the same in `PgSuiteQueue.claimNext`'s SQL). The engine's safety
  rules still shrink a pull after it (coverage, a late runner, near the cap); nothing grows a pull past what the recipe
  named. A fixed plan (no queue wired) runs one command per shard and ignores it.
- **Measured suggestions.** `suiteTuningHints` (`libs/runtime/suite/tuning.ts`) reads the environment's stored durations
  (`runtime_suite_spec_stats`, last 30 days, through the product's read-only reader) and the recipe, and says what a
  recipe key would change, with the numbers: a `shards` ceiling that holds the run well above the wall time its work
  needs, a missing `timeout.spec` while the longest spec takes a minute or more (3x it), a `timeout.shard` the longest spec
  does not fit, a `batch.specs` whose runner start is over a quarter of its work, and a host start that takes most of a
  shard (more hosts mostly add starts; a faster boot is the fix). Nothing under 5 measured specs. A hint is never applied
  by itself; the web writes the sentence and the YAML to paste.
- **Not built.** A runner kept alive across pulls (each pull starts the runner again: Cypress pays its browser start per
  command), a recipe key to declare a custom runner's capabilities, a reset of data between pulls of one shard (the
  shard's services keep their state across its commands, as in CI), and suggestions for the environment's boot itself
  (template, cache) beyond naming it.

### 6.1 Cost optimizations: run only the specs a change can reach

Part of the full plan, not a later phase. Three mechanisms (select, re-push, order) on one stored map, plus a proof.

**The coverage map.** The baseline (which always runs the whole suite) also records, per spec, the source files that
spec exercises. Two collectors, both only on the baseline so a PR run pays nothing:

- **Browser side**: Cypress or Playwright with istanbul or V8 coverage of the app bundle, mapped to source files
  through source maps. Collected per spec (the runner resets the coverage object at the spec start).
- **Server side**: Node V8 coverage of the environment's services (`NODE_V8_COVERAGE` set in the service env during the
  baseline only), so a spec that only calls an API still maps to its handlers. Split per spec by spec boundaries: the
  shard driver flushes coverage (a `v8.takeCoverage()` hook, no restart, D10) at each
  spec start and end and attributes the delta to the spec; the fallback is the spec's start and end timestamps against
  timestamped coverage dumps. Concurrent specs on one service pollute each other, so a baseline shard runs one spec at
  a time against a service (the baseline already pays 10 min a shard; D11 measures the slowdown).

Stored as `runtime_suite_coverage_maps(environment, mainSha, suiteDigest, spec, files[])`, `suiteDigest` being the hash
of the `suite` block and the spec file list, so a changed suite never reuses an old map. Retention: the newest complete
map per environment plus the one before.

**Selection on a PR.** `changed = diff(mergeBase, prSha)`. The selected specs are those whose stored files intersect
`changed`, widened by what the map cannot see:

- *Reverse deps of a changed file that no spec covers directly*: walked with the planner's import graph, `reverseEdges`
  (`libs/runtime/planner/import-graph/reach.ts:323`) and the importer walk (`reach.ts:336`, `routesReaching` at
  `reach.ts:368`), bounded by `IMPORT_GRAPH_LIMITS` (`reach.ts:21`). A file with an importer some spec covers selects
  that spec.
- *Workspace closure*: a changed file in a workspace selects the specs of every app that depends on it, from the
  workspace graph of `monorepo-speed-and-targeting.md` section 2.3 (manifests only, reverse closure).
- *Line-level narrowing is not used*: the unit is the file. The exercised-lines measure
  (`exercisedSummaryOf`, `libs/runtime/run/exercised-lines.ts:32`) already says per file how much a run touched; the
  map reuses its file list format and the same per-file threshold idea, not its line numbers.

**Safety net: run the whole suite when any of these holds** (the unknown is never skipped):

1. a dependency manifest or lockfile changed (`package.json`, `pnpm-lock.yaml`, `yarn.lock`, `go.mod`, ...);
2. build or test configuration changed: the cypress or playwright config, a `Dockerfile`, compose files, `.kodus/`, the
   env schema, the suite block's own files;
3. shared routing or global setup files changed (the router entry, the support or global-setup files of the runner);
4. **any changed source file that no spec covers in the map and that has no covering importer** (unknown means run
   all, never none), except files proven non-runtime by pattern (docs, `*.md`, tests of other layers, assets the app
   does not bundle), listed in the recipe's `suite.ignore`;
5. the map is missing, older than `N` main commits (D12), or has another `suiteDigest`;
6. the diff is huge: more than `suite.full_run_files` changed files that `suite.ignore` does not cover (default 300,
   reason `huge_diff`);
7. no spec has a recorded pass on main (the nearest complete baseline of main's head, the merge base or the map's commit,
   reason `no_main_pass`).

**Specs that always run.** Beside what the map selects, a run adds every spec with no recorded pass on main (a new spec,
or one that failed in that baseline: nothing shows a skip is safe) and every spec `suite.unskippable` names, as a glob of
the spec path or as `@tag`, which matches a whole part of the path (`login.smoke.cy.ts` and `smoke/login.cy.ts` are
`@smoke`). The check's text says how many were added and why. The reach of the diff that classifies a red spec
(9.3) does not grow with them: they run, they are not "reached by the change".

**The diff when the merge base has no map.** The map belongs to the last green main commit that recorded one. When the
merge base is another commit, selection reads `diff(thatCommit, prSha)` (`diffBaseFor`) when the worker's `diffSince` can
produce it, so what main changed in between selects its specs too, and the map is not counted as behind. Without
`diffSince` or when it fails, selection reads the merge-base diff and the freshness rules above apply as before. The
reach used for classification stays the pull request's own diff. `diffSince` has no production implementation yet.

The full suite always runs on main (baseline), and a PR run is also forced full when the PR turns ready for review (D13),
so a draft that iterated on selections still gets one full pass before a human merges. The check says why:
"selected 6 of 74 specs: covers the 9 changed files" or "full suite: package.json changed".

**Shard count** follows the selected specs' stored durations with the 6 rule (`targetShardMs` 8 min): 6 specs of 30 s
is one host, one boot, one PR build. That is the whole saving, since a shard's fixed cost is boot plus build.

**Re-push on the same PR.** The previous run's selection and results are stored (`runtime_suite_runs`). A new push
runs `failedBefore` (specs red on the previous push, after classification, minus `pre_existing`) plus
`select(previousPrSha -> newPrSha)`. If the previous run was full and green and the delta selects nothing, no spec runs
and the check says "no spec covers this change; last full run green (sha ...)". If the previous run was selected, not
full, the union rule holds: the stored map decides on the delta, but a delta that falls in the safety net escalates to
full. A push that changes the merge base (a rebase) resets to a normal selection from the new merge base.

**Risk-first order and fail fast.** Inside each shard the order is: `failedBefore`, then diff-covering specs (more
changed files covered first), then the rest by duration. Balancing (6) still decides which shard a spec goes to; the
order only applies inside the bin. If the first spec batch (the first `max(5, 10%)` specs of the run) already fails over
25%, the engine stops the first pass, marks the remaining as `not_run`, and the classifier sees a mass failure (9.4)
instead of paying the full wall time. Fail fast judges only specs that failed or passed for their own reasons: a spec whose every failed test failed on a
request to loopback (127.0.0.1, localhost, [::1]) that got no answer (reset, refused, timed out, "failed without a
response") is environment noise and takes no place in the batch (a cold emulator at the start of a shard is the case);
a real failure, even in a shard's first spec, still counts. The batch is the first `max(5, 10%)` judged specs in finish
order; ignored specs still ran, so they are never `not_run`. Cost trade-off: noise never stops the pass, so a PR that
really breaks the app would run the whole suite; a second stop covers it: once at least 10 specs finished and over 50%
of them are environment failures, the pass stops and the rest is `not_run` with the cause `environment_down` (not a
platform cause: a PR can take its own services down). Reason: dev Run 107549ae cut a 74-spec suite after 8 on two
cold-emulator `cy.request()` failures and one real failure. Built and unit-tested (engine test
with the fake env); not proven live.

The ratio stop counts only evidence against the PR. It fires only when a main baseline was found for the run (the lookup of
9.5, done once before the first pass and reused by the classifier), and a spec that baseline says failed on main is not
counted in the batch (like an ignored one). With no baseline found (none stored, no main history, nothing in the window) the
ratio stop does not fire: nothing shows the reds are the PR's (dev: 3 of the first 5 specs failed in a login `before all`
hook and 69 never ran, with no baseline). `suite.fail_fast: false` (default true) turns the ratio stop off for a repository
that wants the whole suite always. The `environment_down` stop is a different signal and needs neither the baseline nor the
key. A spec whose test failed an attempt and passed on retry is `passed` (JUnit `flakyFailure`), so a retry never counts as red.

**The classifier is unchanged**: it runs on whatever failed (a re-run only of what failed, on the PR and on main).
Selection decides what runs; classification decides what a red means.

**Proof.** (a) A seeded fixture set of PRs with known regressions (a UI-only change, an API-only change, a shared
util, a CSS-only change, a config change, a change in a file no spec covers, a rename): selected and full run side by
side. **The selection must miss zero seeded regressions** (recall 100% on the fixture), and the report states the
reduction in host-minutes and wall time. (b) In production, a **shadow run**: 1 in `S` selected PR runs (D14) also runs
the full suite in the background and compares; a spec the full run fails and the selection did not run is a selection
miss, stored with the changed files. One miss switches that environment to full for the next `M` PRs and raises an
alert; two misses in ten shadows turn selection off until a person re-enables it (the brake of
`incremental-pr-side.md`, its shadow check and brake at lines 239 and 253 and its step 7 at line 396).

### 6.3 PR selection by spec header tags (`suite.pr_selection`)

A repository that already tags its specs can declare the selection itself instead of waiting for a coverage map. Built and
unit-tested; not proven live.

- **Tags.** Read from the first `header_lines` lines (default 12) of each spec file. `always` and `areas.when` read the first
  line matching `^//\s*@<tag>\s+(\S+)\s*$` (one token; `// @tier critical extra` is no value). `areas.tag` reads every line
  matching `^//\s*@<tag>\s+(.+?)\s*$`, split on whitespace.
- **Areas.** `areas.file` is JSON at the PR head, relative to the repository root: `{ "<area>": ["<glob>", ...] }`. An area is
  touched when a changed file of the PR matches one of its globs. Use `"*": ["app/router/**", "app/start.*"]` for shared
  paths. A match reaches every spec with an area tag, even an area absent from the map. The `areas.when` filter still applies.
  The selection records `*` among the matched keys. The PR's changed files are paths from the repository root; with
  `areas.root: legacy/app` (an app in a subdirectory, whose map's globs are relative to the app) only the changed files inside
  that directory are matched, with the prefix taken off, and a file outside it touches no area. Absent (or `.`), the globs are
  matched against paths from the repository root. When the map was read and no area was touched, the product logs `Runtime
  suite PR selection touched no area` with `reason` `no_changed_file_under_root` or `no_glob_matched`. Glob dialect: `**` as a whole segment is one or more
  characters across `/`, `*` is any run without `/`, `?` stays a regex `?`, everything else is literal.
- **Selected.** A spec whose first `always.tag` value is `always.value`, or (when its first `areas.when.tag` value is
  `areas.when.value`, if `when` is set) one of whose area tags is a touched area.
- **Where.** The product (`RuntimeSuiteInputs.prSelectionOf`) lists the suite's specs at the PR head (the tree), reads their
  headers and the map in one batched read, runs `selectPrSpecs` (`libs/runtime/suite/pr-selection.ts`) and sends the result as
  `prSelection` on `runtime.suite.requested`. The worker runs those specs (the ones it lists, in its order) with no coverage
  selection, no re-push rule, no brake and no shadow, and stores `selection: { mode: 'selected', by: 'pr_selection', always,
  areas }`. A run it chose is no previous run for the re-push rule. Main baselines, shadows and retries naming their specs run as
  before.
- **Fail safe.** No rule, changed files unknown (a cut diff), a platform without a tree or batched read, a failed read, a
  missing or invalid map, a spec past `PR_SELECTION_LIMITS` (knobs.md), or nothing selected: no `prSelection`, logged with
  the reason, and the worker selects as without one. Never fewer specs.
- **Strict gate.** In CI and Run mode, a PR selection containing any spec absent from the worker listing fails the check
  as `list_failed` before execution. An explicit retry may run only its named specs. This guards a missing spec file,
  not individual test cases inside a spec. Unit-tested only.
- **Check.** The title says it, within the 140 characters of a commit status (areas cut first): `Passed · 26 of 74 specs (PR
  selection: always @tier critical + areas billing)`; the summary's selection line says the same.

## 7. Result model and storage

Per spec (and per test inside a spec when the reporter gives it):

```
SpecResult { spec, tests: [{ title, status: passed|failed|skipped|pending, attempts: [{status, ms, error?}] }],
             status, durationMs, shard, host, artifacts: [EvidenceRef], errorSignature? }
```

- **Parsing.** The engine reads the JUnit files the runner wrote (`results.junit`) at the end of each spec batch; a
  JUnit reporter is added by the engine to the command (`--reporter junit`, or `--reporter=blob,junit` for Playwright),
  because the command comes from CI and may not have one. Mochawesome JSON is a second adapter. Merging is the engine's
  own: it never needs a merged HTML report; the per-shard results go straight into one table (so Playwright blob
  merging, `npx playwright merge-reports`, is optional: only for the user's download).
- The engine polls while the runner is writing. It validates XML before accepting a JUnit result and checks
  the size of each chunk when a report exceeds the transport limit. A malformed, empty or short read stays
  eligible for the next poll on the same host. With `gate: strict`, a suite or document declaring more tests,
  failures or errors than its test cases account for also stays pending. Nested suites contribute to their parent.
  A strict report must account for every test case with a matching document total or counts on the suites.
  A retried case that eventually passes can explain one failure or error in a header while keeping its passing status.
  Missing counts leave the report pending for recovery. Counts that match but omit the same cases as the XML
  cannot be detected from that report alone. Permissive mode still accepts reports without counts.
- `errorSignature` = the first error line with numbers, hashes, ports and selectors-with-generated-ids replaced, cut at
  200 chars. It decides "the same failure on both sides" in section 9.
- **Runner-level retries** (Cypress `retries`, Playwright `retries`): kept as `attempts`. A test that failed and then
  passed inside its run is `flaky_in_run` from the start; it needs no re-run.
- **Tables** (Runtime Postgres, the Runtime owns them like `runtime_kept_check_results`): `runtime_suite_runs`,
  `runtime_suite_shards`, `runtime_suite_results` (one row per spec per phase: `shard`, `rerun_pr`, `rerun_main`),
  `runtime_suite_baselines`, `runtime_suite_spec_stats`.
- **Run state.** A run row is `requested` from its insert until its first shard has a host (`SuiteEngine.markShard`, `PgSuiteRuns.markRunning`), then `running` until the conclusion (`finish`). The move is best effort (`suite_run_mark_running` counts a failed write) and never moves a finished run back.
- **Artifacts.** Screenshots, videos, traces go to the evidence store (`run-evidence.ts`, `EvidenceStore`, S3 or file)
  through the cell's upload grants. Today the allowed types are `screenshot-0..9` (2 MiB PNG), `video` (webm), `trace`
  (zip), `logs` (256 KiB text), `har`, and the content types are json, text, png, webm, zip
  (`contracts/evidence.ts:30-60`). A suite needs **per-spec** artifacts and many more than 10 screenshots: new upload
  type `suite-artifact` with a key `suite/<run>/<shard>/<specHash>/<name>`, a per-suite byte budget (default 200 MB), and
  `application/xml` is not an allowed content type, so JUnit is parsed on the host side and stored as JSON
  (`suite-result`, 1 MiB per shard), never as XML. Only artifacts of **failed** specs are kept by default; videos of
  passed specs are dropped.
- **Redaction.** Everything goes through the same redaction as other evidence (S-51, `libs/runtime/redaction`) before
  it is stored; a canary sighting in any output halts the suite run as it halts a Run.
- **Retention.** Results and artifacts follow the evidence TTL (same as Run evidence). Baselines: below.

### 7.1 The baseline store

`runtime_suite_baselines(organization_id, environment_id, main_sha, suite_digest, status, specs jsonb, finished_at)`,
unique on `(environment_id, main_sha, suite_digest)`. `suite_digest` is the digest of the `suite` block plus the spec
list, so a changed command or glob does not reuse an old baseline. `specs` is `{spec -> {status, errorSignature,
durationMs}}`, small (a 300-spec suite is about 40 KB).

- **Retention.** The last 50 shas per environment, and nothing older than 30 days; the newest complete baseline is
  never deleted. A failed baseline (infra) is stored as `incomplete` and does not count as a baseline.
- **Lookup.** By `(environment, sha)`, then the nearest ancestor within 20 main commits that has a complete baseline
  (git ancestry from the Git API; unverified that the platform adapter lists ancestors, otherwise the engine uses the
  stored shas ordered by `finished_at`).

### 7.2 The lazy baseline (decided 2026-11-27)

A full run on every main commit costs about 31 host-minutes (12.2) to answer questions most commits never ask: a PR that
fails nothing needs no main side at all. GitLab and Cypress Cloud decide a flake by comparing outcomes on the same commit,
not by running main every time; sorry-cypress keeps per-spec results. So main is run for the specs a PR failed, and what it
says is kept.

- **When a baseline runs.** A template turning ready still records the request (2.1), the product still issues it, now with
  main's spec files read from the repository tree (no listing host). The worker decides before any host starts
  (`SuiteService.baselineIsDue`, pure rule `baselineDue`): **due** when there is no complete baseline yet (`first`), the suite
  digest changed (`digest_changed`: a spec added, the command changed), selection is on and the coverage map is missing,
  of another digest or past D12's 3 days (`map_missing`, `map_digest`, `map_stale`; not when the newest baseline of this digest
  already tried and recorded only an incomplete map, `mapUnavailable`: a suite with no coverage dumps would otherwise run in
  full on every new template, prod 2026-12-19), or the last full run is older than
  `RUNTIME_SUITE_BASELINE_CADENCE_HOURS` (default 24, `cadence`). An explicit operator full baseline validates the active setup and reruns all specs on its main commit. It has its own run ID and leaves queued automatic requests alone. Otherwise the request ends `skipped` with reason `lazy`
  (shown on the environment page) and nothing runs. `suite.baseline: false` still turns it off.
- **What main said, per spec.** `runtime_suite_main_observations` (migration 66), append-only, one row per spec per run:
  (environment, main sha, suite digest, spec, status, error signature, tests, source `baseline | rerun`). A baseline writes every spec; the
  main re-run of a PR writes the specs it ran. The newest 30 rows per spec and 30 days are kept.
- **Reuse.** The main re-run first asks the store for each failed spec at the PR's merge base, then the template's commit
  (the newest main with a template), for the same suite digest. Runs that agree (all passed, or all failed) are the result, with the
  stored per-test errors, so the classifier sees what a re-run would have said; only the other specs start a main host, and none
  failed-spec left means no host. A spec whose runs at that commit disagree is not reused. Reuse of a result from the merge base does
  not change `baseDrift` (the classifier has one drift per run): D2 still applies as before, conservatively.
- **A red main already shows is not run again on the PR either.** When every stored run at that commit fails the same single test with
  the same error, a PR whose spec fails that test with that error is `pre_existing` with no re-run on either side
  (`failuresMainHas`): main's would be answered by the stored row, and the PR's would only tell `flaky` from `pre_existing`, which
  block nothing (prod 2026-12-21: one spec red on main held every result about 5 min). With `suite.ci_result: tests` the PR's
  re-run stays, unless the test is quarantined as pre-existing on the exact merge base.
- **A benchmark** keeps what main said too: it is a fact of main's commit. It writes nothing about the PR it measures.
- **History for the classifier.** `mainSpecHistory` over the newest 20 runs of a spec: different outcomes on the same commit mean
  flaky (the industry rule). A PR failure that passed on main's re-run, on a spec that is flaky on main with that very failure
  signature, is class `flaky` (`flakyOnMain`), never a finding; a different failure on a flaky spec is still a regression. The
  history ignores the digest, so adding a spec does not reset anyone's record.
- **Cost.** A commit that needs no full run costs one Git tree read; a PR that fails nothing costs no main host; the first PR to fail a
  spec on a commit pays one, the rest reuse it. The cadence bounds how stale selection and the history can get.

## 8. The classifier input: the baseline and the merge base

### 8.1 What the baseline is for

The rule in section 9 does not need the baseline: the re-run on main decides. The baseline is used for three things:
(a) the first signal on screen while re-runs wait ("failed on main at `abc123` too" is shown at once, marked
"unconfirmed"); (b) the fallback when no main host can be had (9.5); (c) per-spec history for flake rates.

### 8.2 Which main

The environment template is the **default branch head at the last bake**, one ready template per environment
(older ones are replaced, `host-providers.md` 8.2). A PR's merge base is usually older. The main re-run therefore runs
on the template's sha (`mainSha`), and records both `mainSha` and the PR's `mergeBase`.

- `mainSha == mergeBase`: exact.
- `mainSha` ahead of `mergeBase`: "main today". A spec that fails on the PR and passes on main may have been fixed
  on main since the PR branched. The result carries `baseDrift: <n commits>` and, in the check, "Update the branch
  to confirm". It still counts as `regression` only when the PR's failing tests are in files the PR touched or that the
  PR's diff reaches (the planner's entry points, `libs/runtime/entry-points`); otherwise it is `regression_unconfirmed`
  and is not a Kody finding (D2 lets the owner choose).
  The reach is read from the coverage map selection uses (6.1: same freshness and digest rules, importer walk and
  workspace closure) over the whole diff from the merge base, not the re-push delta: the specs the diff selects plus
  the specs the PR added or changed. A manifest, lockfile, config or shared-routing change reaches every spec. With no
  usable map (missing, stale, another digest, changes unknown) or a file nothing covers, only the specs the PR changed
  are reached, so main-ahead stays `regression_unconfirmed`, and the report carries `selection.reachUnknown` (the
  reason) so the check says why.
- A baseline exists for `mergeBase` (the exact one): it is used as the main side when a main host is not available
  (9.5), and a spec failing in it is `pre_existing` without a re-run only if the same `errorSignature` failed in both
  that baseline and the PR's two attempts (saves a main run in the common "red since last week" case; the main
  re-run is still started for specs without that evidence, so the decided "re-run on main" holds for the unknown ones).

## 9. The re-run classifier

### 9.1 Scope

Input: the failed **tests** of the PR's first pass (unit of re-run: the spec file, the unit of classification: the test
`(spec, fullTitle)`). Output per test: one class. Nothing is re-run for a spec that passed.

### 9.2 Failure kinds first

| Kind | Examples | Treated as |
|---|---|---|
| test failure | assertion, element not found, command timeout inside a test | goes to the rules below |
| infra failure | shard host lost, runner process crashed with no result file, browser crash, services unhealthy at start (the claim's health probe), `ECONNREFUSED` to a service of the environment during the whole spec, disk full, a forwarded service that stopped answering (`forward_down`, probed, never read from the error text alone; its memory facts are recorded with the shard) | `infra`: the spec is re-run **once on a fresh host**; if it fails again as infra: `unclassified/infra`, never a regression |
| spec timeout | `timeout.spec` exceeded, process killed | a test failure with `timedOut: true`; the rules apply, and a timeout on both sides is `pre_existing` |
| shard timeout | `timeout.shard` exceeded | specs with no result are `not_run`, listed, re-queued once on a new host; still unfinished: `unclassified/not_run`, check `neutral` or `failure` by D4 |

An error is infra only by the closed list of signals above (exit status, missing result file, the cell's health, a
transport `lost`, `StepResult.transport`). The classifier never reads the error text with a model.

### 9.3 The rules (a test failing in the first pass)

PR re-run: the test's spec again, same host, same PR build, 1 attempt. Main re-run: same spec on a template host, 1
attempt. Both run at the same time, and main is given up (its host or its command) once nothing fails again on the PR: its
answer would not be read.
A shard host with no spec to re-run is given back as the re-runs start, and a shard host that re-runs is given back once its
re-run ends; before, all of them idled until main's re-run ended (dev 2026-12-09: 20 hosts, 8 min each).

| First pass | PR re-run | Main re-run | Class | Blocks? |
|---|---|---|---|---|
| failed, each failed test with the error a fresh baseline of the merge base or of an ancestor of it recorded for the spec | not run | not run | `pre_existing` (`planReruns` `redOnMainSpecs`) | no |
| failed | passed | any | `flaky` (passed on retry) | no |
| failed | failed | passed | **`regression`** (fails on PR, passes on main) | yes |
| failed | failed | failed, same `errorSignature` | `pre_existing` | no |
| failed | failed | failed, different `errorSignature` | `pre_existing_changed`: shown with both errors; treated as `pre_existing` for the verdict, flagged for a human | no |
| failed | failed | infra or no host | see 9.5 | no, until decided |
| infra | n/a | n/a | `infra` (9.2) | no |

Notes:

- A spec a baseline records as failed is not re-run when every one of its failed tests shows that spec's recorded error and none
  timed out: both sides fail the same way, and a re-run would only say so again (dev 2026-12-09: 15 such specs held a full suite
  8.6 min on the PR side). The baseline is the merge base's or an ancestor's, with the same suite digest and no more than
  `BASELINE_MAX_COMMITS_BEHIND` main commits old (prod 2026-12-19: PRs based a few commits after the last full run re-ran one such
  spec on both sides, 6-7 min each). The rest of 9.5 still needs the exact merge base. One whose error differs, or that main passed,
  is re-run as before. Such a spec is never `flaky`: a failure that would pass on a retry is reported `pre_existing`. The cost: a
  test main fixed after that baseline and the PR breaks again with the very same error is reported `pre_existing`.
- In queued CI, once all work is assigned, one healthy host stays available to pick up abandoned work. Other idle
  hosts may start one PR re-run each from a completed batch. A host with both passes and failures can only retry
  its own single failing spec, after collecting artifacts. Even if every outstanding spec fails, the run must
  stay within both the mass-failure threshold and the re-run budget. Individual reports count toward this bound
  before a batch ends. The normal diagnosis step joins these re-runs and the publication policy is unchanged.
- In standalone CI with `ci_result: tests`, when there is no full baseline and main is the merge base, a spec
  already quarantined as `pre_existing` can reuse evidence from completed runs in the same organization, repository,
  environment and suite digest at that commit. Every observation must agree on one failing test and signature.
  The PR must report that same single failure, with a title recorded in quarantine. Ambiguous titles, hook failures
  and timeouts follow the normal re-run path. This shortcut cannot detect a pass on retry for that failure.
- A test that passes on the PR re-run is `flaky` even if main also failed; the first-pass failure is not reproducible.
  Its flake counter goes up (section 9.6).
- One PR re-run and one main re-run is the decided minimum. `suite.retries.main` (default 1) may be raised to 2 when the
  number of regressions is at most 5 to double-check a pass on main (D1). A single main pass against two PR failures
  is a strong signal, not proof; the check says "failed twice on the PR, passed once on main".
- Same-signature test: a test that failed in the first pass with signature A and failed in the re-run with signature B
  is treated as failing (any fail), classified by main as above.

### 9.4 Caps and mass failures

- **Fail fast.** The ratio stop of the first pass (6.1) is a mass failure only when a main baseline was found and the specs red on main are left out; without a baseline, or with `suite.fail_fast: false`, a first pass with many reds runs to the end and is judged by the re-run budget below. `environment_down` is unaffected.
- **Re-run budget.** At most `min(failed specs, 40)` specs re-run; the rest are `unclassified/budget` and the check
  says so. If more than 25% of the specs fail in the first pass, no re-run starts (a broken build or environment, not
  a flake): all are `unclassified/mass_failure`, the check fails with "most of the suite failed; this is usually the
  environment, not a test" and the Kody Run gets a boot-style finding, not N regressions. The specs a usable
  baseline records as failing on main do not count toward that 25% (an owner's decision, 2026-11-25): they are
  main's failures, so a repository with many old failures still gets its new ones re-run and judged (kr-mono on dev:
  14 specs that also fail on main hid the PR's 2 regressions behind a mass failure).
- **Time.** The re-run phase has its own cap of 12 min (`timeout.rerun`, derived: 1.2 x the longest failed spec plus
  3 min of boot). Past it, unfinished re-runs are `unclassified/timeout`.

### 9.5 Missing, stale or unavailable baseline and main

Never block on a full main run.

| Situation | What happens |
|---|---|
| Template missing or building | The main re-run host boots from the cell base and builds main **only for the failed specs' services**: too slow (20 min+), so it does not wait: the PR is classified from the first pass and the PR re-run alone: `failed twice on PR`, class `failed_unconfirmed`, check `neutral`-leaning (D4), and a template build is requested for the next run |
| Template sha differs from the merge base | Main re-run on the template (8.2), `baseDrift` recorded |
| No main host in 2 attempts (capacity) | Use the baseline of `mergeBase`: spec passed there: `regression_probable`; failed there: `pre_existing`; no baseline: `failed_unconfirmed`. None of these is a Kody finding |
| Baseline stale (`mainSha` older than 20 commits, or the `suite_digest` differs) | Not used as evidence; only shown as history |
| Baseline of main itself is red for a spec | The spec is `pre_existing` in the baseline; on a PR it is re-run on main only if it fails on the PR (so the cost is zero for a spec that is red everywhere and passes nothing) |

### 9.6 Flake memory

`runtime_suite_spec_stats` also holds `flakeRate` (passed-on-retry / runs, last 30 runs). A spec above 20% is
`known_flaky`: it still runs; a first-pass failure of it that passes on retry costs no re-run on main (it is
`flaky`), a failure that repeats still goes through the rules. The check lists known-flaky specs with their rate.
Detection signals follow the practice of CI products: a test that fails then passes on retry in the same run, and a
test that passes and fails on the same commit; Datadog and Trunk quarantine by failure rate over a window and keep
the test running without blocking; Nx warns a green retry is evidence to investigate, not proof the problem is gone,
and a failure after a source change may be a real regression ([sources](#16-sources)). We do **not** quarantine
(skip) tests in the customer's repository: Kody only stops them from blocking.

## 10. Publishing

### 10.1 The GitHub check

Standalone CI defaults to `suite.ci_result: classified`. Set `suite.ci_result: tests` when the check must fail on
a failed test even if the same failure occurs on the base or passes on retry. This mode enables the strict gate for
standalone CI. Quarantined tests still run and report results. Only the known assertion signature on the same test
can be excepted; a new title or signature in the same spec blocks. The early check and final verdict use the quarantine
in effect at run start. Changes made during diagnosis apply to later runs. Infrastructure failures still count.
Proofs, baselines and shadows keep their configured behavior. See [quarantine-refinements.md](quarantine-refinements.md)
for identity, policies, migration behavior and evidence.

The worker requests a failed check as soon as all planned specs have reported and the stored results confirm a failure.
The Runtime page gets the diagnosis after the re-runs. The worker never sends an early success. Incomplete evidence
waits for recovery. If the broker rejects the early message, the regular final publication retries with the same
idempotency key. Removing the field restores the classified verdict. The early publication path has local test coverage.
Live delivery to GitHub still needs verification.

`libs/runtime-publish` already publishes a Run's check with its own key (`CheckPublisher`, `checkNameOf`,
`publish-environment.ts:41`; the commit `awaiting_approval check with its own key` shows a second key per head).
The suite gets **its own check slot**: `Kody Runtime e2e (<environment>)`, on the PR head, opened `in_progress` when
the suite run starts, updated at each phase (first pass, re-run), closed with the conclusion.

- **Summary table**: totals (passed / failed / skipped), then one row per class: `regression`, `pre_existing`,
  `flaky`, `unclassified`; time-to-result, machine minutes, the baseline sha used and `baseDrift`.
  The summary is at most 20,000 characters (`SUITE_CHECK_SUMMARY_MAX_CHARS`; GitHub's limit for a check summary is
  taken as 65,535, Checks API docs, not fetched here): over it, the newly failing tests of quarantined specs it lists
  leave from the last one back with a line that counts them, the PR selection line names its first 20 areas, and a
  line says the summary was shortened. The counts and the selection always stay.
- **Annotations**: one per failing test of class `regression` (and `unclassified`), file = the spec, line = the
  failing line from the error stack when it is in the spec, message = the error, cut at 400 chars and redacted. GitHub
  accepts at most 50 annotations per request (Checks API docs, not fetched here); more go in follow-up updates of the
  same check run. `flaky` and `pre_existing` are in the table, not annotations.
- **Conclusion**: `failure` if there is at least one `regression`, or an infrastructure red no fresh host recovered
  (whatever the gate), or nothing ran while specs were planned, or the run `errored`; `success` if none (flaky and
  pre_existing never fail); `neutral` if anything is unproven (`unclassified`, `failed_unconfirmed`,
  `regression_unconfirmed`, `regression_probable`, `pre_existing_changed`) and there is no regression, under the
  lenient gate; `timed_out` and `cancelled` as today. CI mode may be set to `strict` (any unproven failure fails) with
  the recipe `suite.gate: strict` (D4). **`neutral` never means pass for infra or errored**: GitHub counts a neutral
  check as passing, so the check is `neutral` only for `no_specs_reached` (the selection chose nothing and nothing is
  red), the lenient gate, and `not_ready` (a run that could not start for a configuration or first-run state:
  `template_missing`, `no_repository`, `no_specs`; so a required check is not blocked in a repo whose suite is not ready;
  `no_host` and `list_failed` are infra faults and fail). Nothing ran while specs were planned fails (`nothing_ran`),
  except when every spec was not run, timed out or over budget, which keeps the gate-dependent handling; any other `neutral` state concludes `failure`. The report builder recomputes that reason
  from the stored classification, gate and selection mode; a stored or redriven message keeps the conclusion it was
  built with. An infra failure titles `Failed: N infrastructure errors`, lists the first 5 specs and the error
  signature, and tells the author to use GitHub's Re-run on the check.
- Links: the Run page (`apps/web .../runtime/runs/[runId]`) for Run mode, a new suite page for CI mode (section 13).

### 10.2 Proof and Proof Flows are two separate things (decided 2026-12-08, Gabriel)

This supersedes the Run-mode stage (decided 2026-12-03) and "the suite ends with its Run" (decided 2026-12-07).

- A Proof Run (`@kody proof`, `@kody runtime`, a PR event that matches a rule) runs only the agent: boot, probes, replay,
  intent. Its request never carries a `suite` section (`RuntimeRunRequestBuilder` builds none), and a Run never starts or
  stops a suite. A worker that still receives a request with a section ignores it (log `run.suite_section_ignored`).
- Proof Flows (the e2e suite) runs on its own lifecycle, in CI mode (10.3): on the PR's own events where the environment's
  `suiteCi` switch (or `API_RUNTIME_SUITE_CI`) is on, and when a person asks with `@kody proof --all`. It publishes only its own
  check (10.1) and is never cut by a Run ending. It stops on a new head or the PR closed (`SuiteCanceller`).
- Select automatic events in Flows or the environment settings. A null `suiteCiEvents` keeps opening, reopening, ready for review and pushes.
  To skip pushes and check again on approval, set `["opened","reopened","ready_for_review","approved"]`. Choose only `["approved"]`
  to wait for a GitHub approval. The integration needs pull request review events. GitHub must confirm that a human owner,
  member or collaborator with write access to the repository approved the current head. Each event works independently.
  With approval enabled, automatic requests share an ID per environment, PR, head and base, including after failure. A new base
  allows another request on a selected event. Manual requests retain their own IDs.
- By default the PR side uses the head. Set `suiteCiPolicy.merge` to true for the test merge of a mergeable GitHub PR.
  The suite ID uses that exact merge SHA. The command carries `mergeSha` for checkout and `prSha` for cancellation and publication.
  Recovery skips heads with an existing CI suite even when the base changes. If GitHub is still preparing the merge,
  the queue retries the verified approval within its retry budget. A merge conflict skips dispatch. The original revision is also used for retries and shadows.
- Set `suiteCiPolicy.workflow` to a base branch file such as `.github/workflows/dashboard.yml` to read `on.pull_request.paths`,
  or set `suiteCiPolicy.paths` to an array of filenames, directories ending in `/**`, or patterns with one segment wildcard.
  The include filter applies to automatic events including approval. Renames check both names. Unsupported syntax, an unreadable
  workflow, an empty file listing or a partial diff leaves the suite eligible. The manual command bypasses this filter.
- `@kody proof --all` asks for both at once: a Proof Run and a Proof Flows run on the same PR, started together, never
  coupled. The comment asks for the suite even where `suiteCi` is off (a person asked), only from someone `whoCanAsk`
  allows, and each such comment is a run of its own (`suiteRunId` includes the comment id, `requestCi` `askedBy`). Plain
  `@kody proof` stays agent-only.
- Several environments on one repository (2026-12-19): CI mode asks every environment of the repository whose switch is
  on, oldest first. An environment with a `scope` skips a PR it does not cover (`outside_scope`, unless asked by hand),
  and publishes its own check, `Kody Proof e2e (<name>)`. `@kody proof --all <name>` asks only the named environments.
- Capacity: a suite holds shard hosts for tens of minutes; the fleet serves a Run's demand before a suite shard's
  (host-providers.md 6.3), so a Proof Run still gets room beside a running suite.
- A canary found in a suite artifact is the suite's own: the engine ends the suite `failed` (`concludeLeaked`) in its check.

The suite's classes (`regression`, `flaky`, `pre_existing`, `unclassified`, specs that did not run) and their cause words are
shown in the suite's own check, not in a Run's verdict.

### 10.2a Why specs did not run

A suite that stops short says so plainly, in the check and in one stdout line, instead of leaving a count of unexplained rows:

- **Shard cap.** Specs a shard left when it hit `suite.timeoutSeconds.shard` (default 25 min) are `not_run` with the cause code
  `shard_timeout`. The check reads "N of M specs ran" and "The shard hit its X min cap (raise `suite.timeoutSeconds.shard` or add
  hosts)"; they are not test findings.
- **No host came.** When no shard host is ready (wait over `HOST_WAIT_MS`, or the fleet failed the host with its reason, such as
  `registration_timeout`), every spec is `infra` on shard 0 and the engine writes the cause on that shard's blocker
  (`kind: host`, signature `host_wait_timeout` or `host_failed:<reason>`). A claim the hub refused already carries its own
  blocker; with no spec run it is named as `claim_refused:<signature>`. The check title is "No host came: no spec ran".
- **Context.** Time waited for a host (`Waited N min for a host`) and why the whole suite was selected (for example
  `map_missing`: no coverage map yet) are added when something did not run.

The classification carries `diagnosis` (counts, shard cap, no-host cause, host wait); the report and the check render it. At the end
of every suite run the engine logs one `suite.diagnosis` JSON line (`specsTotal`, `specsRan`, `notRun`, `infra`, `hostWaitMs`,
`shardCapMs`, `noHostCode`, `selectionMode`, `selectionReason`), with no spec names and no runner text.

### 10.3 CI mode

The same engine; a different trigger and publisher: PR side only, report as the 10.1 check, **no Kody verdict, no
probes, no PR comment**. It does not need the PR side's Kody plan, diff analysis or LLM. The classifier still runs
(re-runs), because "red because of main" is the point. Section 11.

### 10.3a CI mode builds the PR side once (decided 2026-12-08, Gabriel; off by default since 2026-12-09)

Measured on PR #3 of the e2e mirror (suite 3c025dc4): every one of the 6 PR shards built the PR side cold on its own host, 14 to 18
min each while the 6 builds ran at once, before any spec ran. A Run-mode shard already waits for the one PR image its Run builds.

- The first shard whose host came (`prBuilderShard`, the lowest ready shard) builds the PR side; the image store keeps the image
  it pushes (shared-image-store.md). The other shards ask with `awaitPrImage` and the suite's deadline, and pull it.
- The builder's acquire carries `buildsPrImage`, the only thing that lets a suite claim write `pr-<sha>` (`planGrant`); without it no
  pr-image row is started and the others wait out the suite's deadline (dev 2026-12-09, a Flows-only run: 19 shards, 30 min, `no_pr_image`).
  A waiting shard also sends `prImageNoBuilderMs` (`CI_PR_IMAGE_NO_BUILDER_MS`, 3 min): with no image row by then it is refused and
  builds itself; the refused acquire hands its unused repository token back, so the fallback acquire is not `suite_tokens_exhausted`.
- A CI suite for a new head cancels the PR's suites for other heads (`SuiteRequestedHandler`); before, only a Run's cancel did, so a
  Flows-only PR kept its old suite holding the org's suite queue.
- A pool with no image store grants no wait: every shard builds, as before. Nothing else changes for such a pool.
- The builder's image does not come (`PR image unavailable: <cause>`): that shard asks again without the wait and builds the PR
  itself, and so does every shard after it (`ciBuildEach`, log `suite.ci_pr_image_fallback`). In CI mode no spec ends `not_run`
  for a missing image; that rule stays Run mode's.
- The fresh host and the main host never wait for the image.
- Off by default since 2026-12-09 (`RUNTIME_SUITE_SHARED_PR_IMAGE`, 0): every shard builds the PR side itself, in parallel. Measured on
  the dev stack (Flows-only, 20 shards, a 3.2 GB image): the builder was ready in 7m05s from its claim, its push took 5m39s, and the
  siblings pulled and booted in 1 to 2 min more, so the last shard ran 14m18s after the claims while a self-build is ready with
  the builder, about 7 min. The shared path pays only when the build is much longer than push plus pull. Set it to 1 to share.

### 10.3b A private CI measurement: the benchmark (built 2026-12-18, unit and Postgres integration tests; not proven live)

To measure a customer's suite on our machines without touching their PR: `POST /runtime/environments/:id/suite/benchmarks` with
`{ requestId (uuid), prNumber, headSha, maxShards (1..24), reuseRunner?, specs? }`, by who manages the environment; read it back with
`GET .../suite/benchmarks/:suiteRunId` (only a benchmark of that environment). It is a manual CI suite run with a `benchmark` field:

- Pinned: the PR must be open and its head must still be `headSha` (else 409 `head_changed`). One run per `requestId` and settings.
- Silent: no publish target is stored, no check opens or closes (`SuitePublisher` and `SuiteService` skip it), no merge-unavailable
  check, and it neither cancels the PR's suites nor is cancelled by a new push or a close (`livePullRequestRuns`).
- Leaves no trace on the PR's CI: it registers no spec with the quarantine and makes no quarantine decision, writes no spec times
  (`runtime_suite_spec_stats`) or main observations, is never the PR's earlier run (`latestForPr`, the quarantine's latest head), is
  not counted for the shadow check, and is absent from the environment's run history and from the re-run guard.
- `maxShards` caps the recipe's shards (tokens and plan), never raises them. `specs` narrows the run to listed specs (an unlisted
  one ends the run `unavailable`).
- `reuseRunner`: each host runs its specs in one runner call (the fixed plan, `spreadOnto`, then `stealPending`) instead of pulling
  batches from the queue (6.2), so the runner starts once per host. The two are compared by running the same head with and without it.

## 11. Run mode and CI mode: two triggers, one engine

```
SuiteEngine(request) -> SuiteResult
  request: { organizationId, environmentId, suiteRunId, mode: 'run'|'ci'|'baseline', prSha?, mergeBase?, mainSha }
  steps:   plan -> startShards -> firstPass -> collect -> rerun(pr, main) -> classify -> store -> publish
```

| | Run mode | CI mode | Baseline |
|---|---|---|---|
| Trigger | none since 2026-12-08 (10.2): a Run never starts a suite | PR event (`suiteCi` on) / `@kody proof --all` | Template `ready` for a new main sha |
| Sides | PR (suite), main/PR claims of the Run for probes | PR only | main only |
| Publishes | the suite check; the Run's own check/comment and findings come from its probes, independent of the suite | the suite check only | nothing on GitHub; the baseline row and the environment page |
| Kody verdict | the Run's own, from its probes (10.2), never from the suite | no | no |
| Billing | the Run's usage + suite machine-minutes | suite machine-minutes | suite machine-minutes, labelled `baseline` |

The engine is a plain TypeScript module under `apps/runtime/src/worker/suite/` with ports (like `RunDeps`): the
environment runtime (acquire, exec, upload), the fleet demand port, the store, the publisher. A DBOS workflow
`runtime.suite` wraps it with durable steps exactly as `runRuntimeRun` does. Run mode calls it from the orchestrator
as one step group; CI mode and baseline start it from their own command (`RuntimeSuiteRequested`, section 13).

## 12. Limits and cost

### 12.1 Time caps

| Cap | Default | Where |
|---|---|---|
| per spec | none unless the recipe sets `timeout.spec` | the runner's own, plus a host-side cap on each queue pull (6.2) |
| per shard | 25 min, from the shard's own claim ready (a late shard gets the full cap, never past the Run's deadline) | engine kills the shard, `not_run` for the rest; an early finisher's second command (6.6) takes what is left of the cap |
| suite stage in Run mode | 82 min from the Run's start, less 5 min for the verdict (77): `RUN_TIMEOUT_MS` 45 (the PR image's build and push) + shard cap 25 + re-run 12 (`SUITE_STAGE_BUDGET_MS`, `run-orchestrator.ts`); hard bound 90 (`SUITE_STAGE_HARD_MS`) | a flat 40 min cut a suite whose first shard was ready at +35 min. The shard's PR image wait ends at this deadline (the hub is sent it as `prImageDeadlineAt`), or at once when the image's builder is gone with no hold left; there is no separate 30 min cap. The workflow settles the suite after the Run ended, which the 45 min sweep does not read |
| re-run phase | 12 min | 9.4 |
| suite run total | 60 min | then `timed_out` |
| exec polling | each poll under 600 s | protocol cap |

The PR side build keeps the Run's existing 45 min boot budget; the suite timers start after the build. In Run mode the
suite shards hold their own claims, never the Run's: each shard's claim is renewed while the engine holds it (`suite-environment.ts`, `ClaimLeaseKeeper`), and the Run's PR claim keeps its own lease for the probes (`lease-keeper.ts`).

### 12.2 Cost per PR (formula)

```
hostMin(PR) = sum over shards s of ( boot_s + build_s + suite_s )          first pass
            + sum over rerun-pr hosts ( rerun_pr )                          0 new hosts: same shard host stays
            + boot_main + sum over failed specs ( main_run )                one extra host, only if failures
cost(PR)    = hostMin(PR) / 60 x usdPerHostHour                             the provider's rate for the class
```

Customer's CI shape on the host: boot 0.3 + build 7.1 (CI figure; on the cell it is higher, section 15.1) + suite 10 = 17.4
per shard, 3 shards = 52 host-min (priced at the provider's per-minute rate). The target of about 40 host-min needs the build below 3 min per shard (the
incremental PR side) or fewer shards. Re-runs: PR re-run 0.2 x suite for 5 failed specs of 30 s each = 3 host-min; main
re-run host 0.3 + 3 = about 4 host-min. A red PR costs about 7 host-min more. A green PR costs nothing
extra. Baseline: 3 shards x (0.3 + 10) = 31 host-min per main commit, no build. At 20 main commits a day: 620 host-min,
$0.74 a day.

With selection (6.1) the formula is unchanged and only its inputs shrink: `shards` is computed from the selected specs,
and a selected run on one host is `boot 0.3 + build 7.1 + suite (selected)`.

| PR shape | Host-min | Note |
|---|---|---|
| Small PR, a few specs selected, 1 host | about 5 to 10 | 0.3 + 7.1 + about 1 to 3 of specs; was about 52 |
| Re-push fixing a test | about 3 to 5 | failed specs plus delta only; the PR build is rebuilt once, incremental |
| Re-push, last full run green, delta selects nothing | about 0 | no host started |
| Dependency, config, shared-routing or unknown-file PR | about 52 | full suite, as above |
| Baseline per main commit | about 31 | unchanged; coverage collection adds its slowdown (D11) |
| Shadow full run (1 in S PRs) | about 52 in the background | adds 52 / S per selected PR on average |

The numbers are estimates until the fixture run (section 16).

### 12.3 Where it is shown

Machine-minutes of a suite shard are claims of consumer `suite`, priced by `run-cost.ts` from the host's
`usd_per_hour` (cell → host → pool) and listed in the usage report (`libs/runtime/api/domain/usage-report.ts`) as a new
line `suite` split `baseline | pr | rerun`; the Runs page shows the PR's suite cost; the CSV export gets a column.
A org ceiling `suiteMinutesPerDay` (machine minutes, default 600) refuses new suite runs past it with a visible
reason, like `MachineMinutesChanged`.

## 13. Security

- **PR code is untrusted.** The shard runs the PR's tests, which are code. It gets exactly what a PR claim gets today:
  the environment's **sealed secrets** as placeholders swapped by the credential injector at the egress, the
  environment's approved egress hosts, no repo token beyond the claim's download token, no Kodus credentials, no LLM
  token. The suite adds **no** secret and no new egress.
- **Fork PRs.** A fork PR's claim has no approved egress (`forkPullRequest: true`, `run-orchestrator.ts:220`) and waits
  for approval (`awaitForkApproval`); the suite does not start before the same approval, and a suite never runs in CI
  mode for a fork without it.
- **Artifacts.** Redacted like other evidence (S-51), canaries watched; a video or screenshot can show a rendered
  secret, so videos are off unless `artifacts` names them, are kept only for failed specs, and are served through
  signed short-lived URLs like screenshots (`signEvidenceUrl`). The recipe author writes `results.artifacts` by runner (Cypress
  `cypress/screenshots` and `cypress/videos`, Playwright `test-results`), so a failed spec's files are kept; naming a directory
  does not turn video recording on, the repository's own config decides. A recipe that names no `results.artifacts` still
  keeps the runner's screenshots (Cypress `cypress/screenshots`), never its videos (`FALLBACK_SUITE_ARTIFACT_DIRS`). A Cypress `.mp4` is kept like a webm (20 MiB, not
  scanned). Files of a failed spec that were left out are counted by reason on its result and the suite page says so.
- **Host isolation.** One host per shard, destroyed after the suite run (`snapshots: false`). The template is main,
  built from the default branch (S-52); a PR's code never enters a template.
- **Main re-run.** Runs the default-branch tests against the default-branch build: no PR code.
- **Test data.** Specs write to the environment's own databases/emulators inside the claim; nothing outside leaves
  the cell's egress.
- **Quota abuse.** A PR can loop a test; caps in 12.1 and the org ceiling bound it.

## 14. Failure modes

| Failure | What happens |
|---|---|
| Template missing | The shard host boots from the cell base and builds the **PR side** cold (the same as a Run today); the suite run takes longer (build 20+ min on the cell, section 15.1); a template build is requested; the check says "started without the template" |
| agent37 host unavailable (`host_unavailable`) | The shard is retried on a new host once; two failures: its specs are `not_run`, re-queued onto the other shards' hosts when they finish, else `unclassified/not_run` |
| Shard crash (runner dies, host lost mid-shard) | Specs with a result stay; the rest re-run **once** on a new host (same plan slice); a second crash: `infra`, not a regression |
| Services unhealthy in the PR side | The Run's existing boot verdict (`could_not_boot`) applies in Run mode; in CI mode the suite is `infra`, check `failure` (`infra`, never `neutral`) with the boot error |
| Re-run main host cannot start | 9.5 |
| A forwarded service never answers, or stops answering mid-shard (with or without Kodus's localhost forwarder in the suite container) | `forward_down` (section 4): the specs it left are `infra`, not failed tests; the service's memory facts (cgroup, top processes) are recorded with the shard. Built and unit-tested, not proven live |
| A workload service the cell reported dead (`workload_state` row `<service>:oom_killed\|exited:<exit>:<n>`, with the limit in MB and how the kill was confirmed) and any failed spec after it (read once per poll; the spec's own error does not matter: a dead emulator shows as URL assertions and `cy.wait()` timeouts) | `service_died: <service> was killed for memory (exit 137): <reason>` (`SuiteEngine.serviceDied`, independent of the forward probe): the spec and the ones it left are `infra`, not failed tests. A service killed for memory sends no spec to the fresh host (the same machine size kills it again); a plain exit keeps the fresh host. A cgroup-only row names no service and changes nothing. Unit-tested, not proven live |
| A baseline loses specs to infrastructure (host lost, runner, `forward_down`, `not_run`) | Those specs are run once more on a fresh host (shard index 62) before the baseline is stored; what the fresh host loses too stays lost, so the baseline is `incomplete` as before (`SuiteEngine.retryBaselineLoss`, baseline mode only). Unit-tested, not proven live |
| A PR image row left `failed` by an earlier attempt of the same commit | Not sticky: a waiting shard believes it only after a 90 s grace (`PR_IMAGE_STALE_GRACE_MS`) while a new Run's builder restarts the push, bounded to 3 push grants a day per commit (`PR_IMAGE_MAX_ATTEMPTS_PER_DAY`), 8 when the last builder ended without a result (`PR_IMAGE_MAX_ATTEMPTS_ABSOLUTE`); a failure the shard watched happen (it saw the row `pending`) is believed at once. See `shared-image-store.md` section 15. Unit-tested, not proven live |
| The cell's PR image push fails | Each image is pushed up to 3 times with a fresh registry grant and its own timeout; the reason sent to the hub is `push_failed: <class>: <short scrubbed message>` (class `token_expired`, `timeout`, ...). Unit-tested, not proven live |
| Output flood | exec output capped per call; logs uploaded with the 256 KiB `logs` limit, truncated with a marker |
| Hub or worker restart | The DBOS workflow resumes; shards have stable step ids; a shard already finished is not re-run (its results are stored per spec as they arrive) |
| Spec list changes between shards (same PR) | The plan is stored; a push cancels the suite run (a new head, a new run) as Runs do; `SuiteCanceller.cancelRun` cancels any run by id (baselines too); the cancel of a PR calls it for the PR's Run-mode suites, no route calls it for a baseline yet; a run whose row is found ended by hand stops itself at its next demand refresh |
| Duplicated demand / double start | idempotent by `suiteRunId` + shard index (the DBOS key) and the host's `Idempotency-Key` |
| The recipe's suite cannot run in its service (no spec there, or a runner that leaves no result file) | Caught by the setup, not by the Runs: after the ready check the setup runs one spec of the suite in `suite.service` on the default branch (`worker/setup/suite-check.ts`, step `suite`). A suite that cannot run blocks the setup with `suite_unrunnable` (kind `toolchain`), its evidence the runner's own lines, so Kody's author gets it back inside the same setup and rewrites the recipe (kr-mono on dev: the repository's `.dockerignore` left `cypress/` out of the suite's image, and every spec of every Run was `infra`). A spec that ran red is a suite that runs; a timeout, a lost transport or a cell without `execService` is no verdict |
| Shard claims booted without the environment's recipe | Every suite acquire carries the recipe and machine size the setup recorded, Kody's files included (`suite-environment.ts` `bootingAsRuns`, `setup/recipe-for-claim.ts`), as a Run's claims do |

## 15. What changes where

| Area | Modules |
|---|---|
| Recipe schema | `libs/runtime/protocol/recipe.ts` (`SuiteSchema`, limits, `Recipe.suite`), the Go cell's recipe parser (accept and ignore), `libs/runtime/protocol/fixtures` shared vectors |
| Recipe author | `libs/runtime/api/application/recipe-author/ci-evidence.ts` (structured `suiteCandidate`), `recipe-author.agent.ts` (write the block), `authored-recipe-policy.ts` (validate it) |
| Contracts | `libs/runtime/contracts/runtime-commands.ts` (`RuntimeSuiteRequested`, `RuntimeSuiteRetried`), `enums.ts` (`CLAIM_CONSUMERS += 'suite'`, `RUN_TRIGGERS`, finding kind `e2e_regression`), `evidence.ts` (`suite-artifact`, `suite-result`), `libs/runtime/run/run-messages.ts` (suite section of the Run request), new `libs/runtime/suite/` (pure plan, balance, classify, JUnit parse: unit-testable with no I/O) |
| Worker | new `apps/runtime/src/worker/suite/` (engine, shard driver, detached exec poller, stores, publisher port); `run-orchestrator.ts` (a suite stage after the PR boots, `verdict` rules); `run-evidence.ts` (suite artifacts); `hub-environment-runtime.ts` (`AcquireRequest` `consumer: 'suite'`, side) |
| Protocol and hub | `libs/runtime/protocol/messages.ts` (consumer, claim policy for `suite`; optional `exec.start`/`poll`, D3), hub routing of the `suite:` bound key and claim ownership, admission checks |
| Cell (Go) | `apps/runtime-cell`: claim of consumer `suite` (Run-like), upload grants for `suite-artifact`, the service-level exec of a detached command. No browser-runner change |
| Fleet | `apps/runtime/src/fleet/per-run-host.ts` (bound key kind `suite`), `libs/runtime/placement/candidate-pools.ts` (`boundKeyOfSuite`), demand rows per shard, `template-rebuild.ts`/`template-trigger.ts` (enqueue the baseline when a template is `ready`), pool admission for customer orgs |
| Persistence | Runtime Postgres migration: `runtime_suite_runs`, `_shards`, `_results`, `_baselines`, `_spec_stats`, `_queue`; stores in `apps/runtime/src/worker/suite/` (like `pg-kept-check-results.ts`) |
| Publish | `libs/runtime-publish` (suite check slot and key, annotations in `ChecksPort`, `render-runtime-comment.ts` suite section, `runtime-publication.ts` model) |
| API and web | `libs/runtime/api` (suite use cases: list, retry a shard, rerun failed, enable CI mode in settings, usage line), `apps/web/src/app/(app)/runtime/runs/[runId]` (E2E suite tab), new `runtime/suites/[suiteRunId]`, settings: suite on/off, mode, gate |
| Cost | `libs/runtime/api/application/run-cost.service.ts`, `domain/usage-report.ts`, usage CSV, org ceiling |
| Coverage and selection | new `libs/runtime/suite/select` (pure: map, changed files, safety net, re-push, order, no I/O), `apps/runtime/src/worker/suite/` coverage collector on the baseline shard driver (browser coverage flag, `NODE_V8_COVERAGE` for services, per-spec flush), `runtime_suite_coverage_maps` store, import graph and workspace graph reused read-only (`libs/runtime/planner/import-graph/reach.ts`, `libs/runtime/planner/workspace-graph`), shadow comparer, recipe `suite.ignore` and `suite.coverage` keys in `libs/runtime/protocol/recipe.ts` |
| Docs | `docs/runtime/glossary.md`, `architecture.md` |

### 15.1 Contradictions with the decided shape (found in the code)

1. **Resolved: agent37 admission.** A pool no longer needs `admission.allowOrgs`; the product's release track and plan
   decide which orgs run, and a pool that names orgs still makes the template step refuse the others.
2. **The PR side must be built on every shard host.** The template is main's build; a PR needs its own. The cell's
   PR build measures 17 to 31 min on this repository family (`incremental-pr-side.md` table) against 7.1 min on CI,
   and with 3 shards the build is paid 3 times (no cross-host image sharing while pools have no registry: the dev stack runs with none for now, `shared-image-store.md`). The target of about 40 host-min is **not reachable without the incremental PR side** (on hold) or a
   build-once-share step. Without it a PR run is about 3 x (20 + 10) = 90 host-min. See D5.
3. **`exec` cannot carry a 10 to 25 min command**: `timeoutMs` max 600 s and 192 KiB output per call
   (`messages.ts:27`). Worked around with a detached command and polling (section 4).
4. **Evidence types** have 10 screenshots and one video per Run; no per-spec artifacts and no XML. A new
   upload type is required (section 7).
5. **The template is one per environment and follows the default-branch head**, not the PR's merge base
   (`template-rebuild.ts`, replacement rule in 8.2): "re-run on the merge-base main" is not directly possible; the
   main re-run is on the template's sha with `baseDrift` (section 8.2).
6. **`bakeFingerprintOf` rebuild is periodic** (`REBUILD_WINDOW_MS` 24 h, a pass, `template-rebuild.ts:11-13`), not
   instantaneous per commit; a baseline can lag the commit by a pass plus the setup time (20 to 35 min on a big
   monorepo, `incremental-pr-side.md`). Section 2.1 step 5 and 8.2 cover the lag; whether the pass is frequent
   enough is D6. The default-branch setup after a push is requested by `RuntimeDefaultBranchPushSetup` (fork-from-checkpoint.md R6): coalesced per environment, the newest commit runs once after a running setup.
7. **A Run is a pair of sides** (`acquireRequest` side `base`|`pr`); the suite wants one side at a time, many hosts.
   It is a new claim consumer, not a mode of the Run's two claims.

## 16. Metrics that prove it

All measured on a seeded fixture repo (a small app with a Cypress suite of 30 specs and a Playwright twin) and one
real customer-shaped run:

| Metric | Target | How |
|---|---|---|
| Time-to-result (green PR) vs the customer's CI 18 min | at most 18 min with the incremental PR side, reported honestly otherwise | wall time `requestedAt` to check close |
| Cost per PR | at most 40 host-min first pass; red PR at most +8 | `runtime_claims` of consumer `suite`, by phase |
| Classifier precision | 100% of seeded `regression` caught, 0 seeded `pre_existing`/`flaky` labelled `regression` | fixture with a known PR set: 3 regressions, 3 pre-existing failures (red on main), 3 flaky tests (fails 1 in 3 by a seeded counter), 2 infra faults (kill a shard, block a service) |
| Classifier stability | same labels on 10 repetitions of the same PR | repeat |
| Balance | slowest shard at most 1.25x the mean | per-shard time |
| Baseline reuse | 100% of PRs on a base with a baseline run no full main run | counter of main hosts per PR |
| Flake false-block rate | 0 PRs failed by a `flaky` | counter |
| Selection recall | 100% of seeded regressions run by the selection (0 misses), safety net triggers on the seeded config and unknown-file PRs | fixture PR set, selected vs full side by side (6.1) |
| Selection saving | small PR at most 10 host-min; re-push fixing a test at most 5; reported against the full run | `runtime_claims` by phase, both runs on the fixture |
| Production selection misses | 0 in shadow runs; one miss switches the environment to full | `runtime.suite.selection_miss`, shadow compare |

Dashboards and events: `runtime.suite.run{mode,outcome}`, `runtime.suite.shard_ms`, `runtime.suite.classified{class}`,
`runtime.suite.host_minutes{phase}`, `runtime.suite.selected{mode}` (`selected|full_safety_net|full_stale|none`), closed labels (`apps/runtime/AGENTS.md`).

## 17. Build plan (the whole plan, in order; each step starts with a failing test)

1. **Pure suite library** `libs/runtime/suite`. Test first: balance puts a 5-spec/3-bin fixture in the exact bins by
   stored durations, falls back by size without stats, gives new specs the average, and `shardCount` follows 9.x.
   Then: JUnit and Mochawesome parsers (a fixture with a failed, skipped, retried-then-passed test), the
   `errorSignature` normalizer (two errors differing in a port normalize equal).
2. **Classifier**, pure, table-driven from section 9.3 / 9.5 / 9.2 / 9.4: one test per row, including mass failure,
   budget, infra, timeout on both sides, base drift. Written to fail until the function exists.
3. **Recipe schema**: a recipe with a valid `suite` parses; unknown keys, `--record`, a command over 1 KiB and 17 env
   entries are refused; the Go cell parses the shared vectors. Then `ci-evidence` returns a `suiteCandidate` from a
   fixture workflow (cypress with matrix 3, `--record --parallel` stripped, secrets as names only).
4. **Contracts and persistence**: command schemas round-trip (like `workspace.spec.ts`), migration applies, the
   stores' integration specs (spec stats update only on passes; baseline unique key; retention keeps the newest
   complete one) run against Postgres.
5. **Fleet**: `boundKeyOfSuite`, N demand rows per suite run, `per-run-host` serves a `suite:` key and keeps the host
   until the suite ends (fake provider spec like `per-run-host.spec.ts`), fewer hosts than shards spreads specs.
6. **Cell and hub claim** of consumer `suite`; detached-exec poller against a fake environment runtime: a 25 min
   command is started once and polled in under 600 s calls, a crash with no result file is `infra`.
7. **Engine first pass** with fakes: shards, streaming results, shard timeout `not_run`, crash re-run once.
8. **Engine re-run**: PR re-run on the shard host, main re-run on a template host, rules end to end on the seeded
   fixture's fake runner (regression, pre-existing, flaky, infra).
9. **Baseline trigger**: a template turning `ready` enqueues a baseline, coalesced; the PR run uses it per 9.5.
10. **Coverage on the baseline**. Test first: a fixture app with 3 specs, two touching different files and one an API
    call only; the baseline stores a per-spec file list that differs per spec, with server files present for the API-only
    spec; a PR run collects no coverage (no `NODE_V8_COVERAGE`, no slowdown); two specs never run concurrently against
    one service in a baseline shard.
11. **The map store**. Test first: a map is stored per (environment, main sha, `suiteDigest`); a changed spec list gives
    another digest and the old map is not reused; retention keeps the newest complete map and the one before.
12. **Selection and the safety net**, pure. Test first, table-driven: a changed covered file selects exactly its specs;
    a reverse-dependency file selects through the import graph; a workspace dependency selects the dependent app's
    specs; each safety-net row (manifest, lockfile, config, shared routing, uncovered file, missing map, stale map, other
    digest) returns `full` with its reason; an ignored doc file selects nothing; unknown never returns an empty
    selection. Shard count from the selected durations (one host for 6 short specs).
13. **Re-push mode**. Test first: previous red spec plus delta specs run; previous full green plus an empty delta runs
    none and the check text says so; a delta in the safety net escalates to full; a rebase resets to selection from the
    new merge base; a `pre_existing` earlier failure is not forced in.
14. **Risk-first order and fail fast**. Test first: within a bin, failed-before then diff-covering then the rest by
    duration; balance unchanged; 3 of the first 10 specs failing (over 25%) stops the first pass and marks the rest
    `not_run`, 2 of 10 does not; reds on a dead local service and a shard's first spec are not counted. Only with a main
    baseline found, and specs red on main do not count; `suite.fail_fast: false` turns it off (6.1).
15. **Publish**: check slot, summary (with the selection reason), annotations (over 50 paged), conclusion rules; the suite's own
    check conclusion (the Run's verdict no longer reads it, 10.2).
16. **Run orchestrator stage and CI mode trigger**; one engine, both modes' publish differences tested.
17. **API, web, usage**: suite tab and page (selected vs full, why), settings, usage line (`baseline | pr | rerun |
    shadow`), org ceiling.
    **Built (the owner's approved prototype).** Routes: `GET /runtime/runs/:id/suite` (the Run page's "e2e suite" tab: the verdict's
    fields, four facts, the failed tests as Regression / Unclassified / Already failing on main / Flaky, "Why these N specs", the
    shards, the passed list), `POST /runtime/runs/:id/suite/retry` ("Re-run failed": `RuntimeSuiteRetried` of scope `failed`, tokens
    minted by the product like CI mode), `GET /runtime/runs/:id/suite/artifacts?spec=&name=` (a 5-minute URL for a file the suite run
    stored; the key is found server side), `GET /runtime/environments/:id/suite` (Settings) and `POST
    /runtime/environments/:id/suite/selection/resume`; the usage report gains `suite`. **Where each setting lives.** The recipe owns the
    command, the specs, the results, the shard ceiling (`suite.shards`) and the gate (`suite.gate`, D4): Settings shows them read-only with
    "Edit .kodus/workspace.yaml", never a control. The environment owns two switches: "Run Flows automatically" is a product column
    (`runtime_environments.suite_ci`, null follows `API_RUNTIME_SUITE_CI`), and "run only the specs the change reaches" is the Runtime's state
    (`runtime_suite_selection_state`, which the shadow check also writes): the product asks through `runtime.suite.selection_changed` on
    the control lane and never writes it; a brake the shadow check set shows as "paused" with Resume selection, a person's off as the
    switch it is (`off_by`). **Stored data the screens needed.** A selected run stores `reachedBy` (changed file to specs) so "why these
    specs" is shown, not recomputed; a run stores the machine time its hosts were held (`first_pass_ms`, `rerun_ms`), first pass apart from
    re-runs. The usage line per kind (PR, baseline, re-run, shadow) is runs and those minutes; "minutes saved by selection" is only
    what a full shadow run measured (its first pass less the selected run's, over the pairs that finished), never an extrapolation, and
    absent when none could be measured. Not built: a page for a CI-mode suite run (`runtime/suites/[suiteRunId]`); the Run's tab shows
    a Run's suite, and a retry's result is published to the suite's check.
18. **Evidence**: `suite-artifact` upload type, budget, redaction and canary specs; failed-only retention.
19. **Shadow check**. Test first: every `S`th selected run also enqueues a full background run; a seeded spec the
    selection skipped and the full run fails stores a `selection_miss` with the changed files and switches the
    environment to full for `M` PRs; two misses in ten shadows turn selection off; the shadow run never publishes or
    blocks the PR check.
20. **Live validation** (through the product, `verify-runtime`): the seeded fixture on the dev stack with an agent37 pool
    for Kodus's org; the seeded PR set selected vs full (recall 100%, saving reported); measure section 16; then the
    customer-shaped repository, reading its data only.

21. **Dynamic queue** (6.2). Test first: a spec nobody else holds is handed to exactly one shard when ten pull at once (Postgres);
    a lapsed lease re-queues, a renewed one does not, the third hand-out is `abandoned`; a slow spec the stats did not know
    no longer makes its shard the tail; a lost host's specs are run by the other shard with no fresh host; the results model
    and the re-run flow are the fixed plan's.

22. **Lazy baseline** (7.2). Test first: a stored (environment, sha, digest, spec) result is found and another digest's is not
    (Postgres); the main re-run reuses it with no host and the same class, and not when the commit disagreed with itself; a
    baseline records every spec; `baselineDue` per reason and at the cadence's edge; a PR failure main also flakes on is `flaky`
    and another failure is still a regression; the worker ends a commit whose suite, map and cadence are fresh as lazy with no
    host and runs one whose digest or map is not.

## 18. Open decisions (with a recommendation)

| # | Decision | Recommendation |
|---|---|---|
| D1 | Main re-run attempts | 1, and 2 when at most 5 regressions (cheap, doubles confidence where it blocks) |
| D2 | `regression` when `baseDrift > 0` and the diff does not reach the spec | `regression_unconfirmed`, not a Kody finding; "update the branch" hint |
| D3 | `exec.start`/`poll` in the protocol vs detached wrapper | wrapper first (no protocol change), protocol later if two consumers need it |
| D4 | Check conclusion for `unclassified` without regression, and `strict` gate | `neutral` by default; `suite.gate: strict` per repo |
| D5 | PR build cost on N hosts | do the incremental PR side first, or cap shards to 2 on large-build repositories until it ships; do not build a registry just for this |
| D6 | Baseline lag after a main push | have the baseline wait for the template; show "baseline pending" and use the nearest ancestor baseline; a push-driven setup request if the 24 h pass is too slow |
| D7 | Customer orgs on agent37 | decided: admitted by the product's release track and plan, no per-org list in the pool |
| D8 | Videos | off by default, failed specs only when enabled |
| D9 | Suite in Run mode in parallel with probes, or after | in parallel, from the start of the Run: the suite runs on its own hosts, not the PR claim (decided with the parallel start) |
| D10 | Server coverage method per spec | `v8.takeCoverage()` flushed through a small hook the baseline injects (`NODE_OPTIONS` preload) at spec boundaries; fall back to timestamps against periodic dumps; no APM agent |
| D11 | Baseline slowdown from coverage and one-spec-per-service | measure on the fixture; accept up to +30% on the baseline (it is off the PR path); if over, collect server coverage on a sample of baselines and keep the last complete map |
| D12 | Map staleness `N` | 20 main commits or 3 days, whichever first; a stale map means full, not a guess |
| D13 | Periodic full PR run | one full run when the PR turns ready for review, plus the main baseline; no timer on drafts |
| D14 | Shadow ratio `S` and switch window `M` | `S` = 5 for the first 50 selected runs of an environment, then 10; one miss means full for the next 10 PRs; two misses in ten shadows turn selection off |
| D15 | Specs that cover everything (a login-in-every-spec file) | files covered by over 50% of specs are dropped from the map as noise (they would select all) and a change to them is a safety-net full run |
| D16 | Selection for a repository with no coverable bundle (minified, no source maps) | browser side off, server side only; if neither is available the environment stays full and says so |

## 19. Sources

- Splitting Cypress without Cypress Cloud, `cypress-split` (SPLIT / SPLIT_INDEX, timings file `SPLIT_FILE`, average for
  unknown specs, name-based fallback): https://github.com/bahmutov/cypress-split
- Playwright sharding (`--shard=x/y`, per-file without `fullyParallel`, blob reporter and `merge-reports`):
  https://playwright.dev/docs/test-sharding
- Flaky detection and quarantine practice (retry-on-failure classification, same-SHA pass/fail, failure rate over a
  window, quarantine that keeps running, a green retry is not proof):
  https://tuist.dev/blog/2026/01/27/flaky-tests, https://docs.datadoghq.com/fr/tests/flaky_management,
  https://nx.dev/docs/kb/flaky-tests-in-ci, https://blog.gradle.org/how-we-handle-flaky-tests-in-gradle,
  https://www.harness.io/blog/flaky-test-tooling-landscape-2026 (found by search; Datadog, Nx and Tuist points are the
  search summary, not read in full; Buildkite Test Engine was not found).
- agent37 VM instances: https://www.agent37.com/docs/agents-api/vm-instances (cited by `host-providers.md`).

## 20. Repairing a test that always fails on main

> Status: written and covered by specs, off by default (`API_RUNTIME_E2E_REPAIR_ENVIRONMENTS`). Not yet run in a deployment.

Quarantine takes in flaky tests only. A test that fails on main every time is reported as `pre_existing` and stays broken until
someone looks. Where an environment opted in, Kody looks.

```mermaid
flowchart LR
  A[main observations] -->|same error twice in a row, no pass on that commit| B[agent reads the repository]
  B --> C{guard}
  C -->|refused| B
  C -->|ok| D[pull request]
  B -->|cause not proved| E[nothing changes]
  D --> F[the suite runs on it] --> G[comment: proven, not fixed or not proven]
  D --> H[a person merges]
```

- **What it picks.** Tests that share an error are one repair (`domain/e2e-repair.ts` `groupByError`). A flaky test is never picked.
- **What the agent can do.** Search, list, read, and edit in memory (`application/e2e-repair/e2e-repair.agent.ts`). It runs no
  command and holds no credential. It names the cause: `product_bug`, `outdated_test`, `test_environment` or `unknown`.
- **The guard** (`repair-guard.ts`, no model). A product bug is never fixed in a test, and an outdated test is never fixed in the
  product. An outdated test also needs a quote of product code. In any test or runner config it refuses a removed or weaker
  assertion, a skip, a renamed test, a mock, a retry, a wait, a timeout and a condition. CI files, lockfiles, secret files and
  `.kodus/` are out of reach. What it cannot know is whether a value the test expects was right: that is why such a pull request
  asks the reviewer to confirm.
- **The proof** is read test by test from the pull request's own suite run (`proofOf`). The check does not say it: a failure main
  already has never blocks a pull request, and a spec whose tests were skipped ends green.
- **Limits.** One attempt per tick, `API_RUNTIME_E2E_REPAIRS_PER_DAY` per environment, at most 1.2 M tokens of the organization's own
  budget, and the same failure is not tried again for 30 days. An environment that does not run the suite on pull requests is
  skipped, because nothing would prove the repair.
- **Not covered.** Flaky tests, the run's screenshots and logs (the agent gets the error text only), and a notice when no cause was
  found (it is only logged).
