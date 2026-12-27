# runtime-test-planner

> - **Answers:** Does Kody Runtime's test planner probe the route a pull request's change reaches (with `via` for a file with no route of its own), probe nothing the diff does not reach, and name in `cannotProve` what no probe can reach, better than the 2-turn loop it replaced?
> - **Runs:** on demand (`node evals/runtime-test-planner/run.js`). Not in `evals/stages.js` or the wiring smoke: those list code-review steps, and the Runtime planner is not one.
> - **Run it:** `node evals/runtime-test-planner/run.js --model=<id>` · `--planner-host=worker|product` · `--cases=<id,...>` · `--set=full|grafana|synthetic` · `--sides=planner` (skip the baseline) · `--output=<result.json>` · `--record` (appends to `evals/results/runtime-test-planner.jsonl`)
> - **Gate:** `--gate` requires a calibration for the selected host, headline side and complete dataset. The historical floor applies only to `--planner-host=product`; worker, narrowed sets and uncalibrated models exit2 before credentials/providers load.
> - **Cost:** per case, one planner Run (0 to 3 rounds of the harness agent: none when the diff has nothing to trace) and one baseline Run (2 model calls). On deepseek-v4-flash@fireworks, 2026-11-07: planner 93k to 133k input tokens over the 10 cases (two runs), baseline 56k in and out.

## Evidence scope after the worker migration

The runner now defaults to `--planner-host=worker`: the actual
`WorkerRunPlanClient`, product `RuntimeModelTurnGatewayUseCase` and
`RuntimePlannerSourceUseCase`. The no-network adapter in `planner-host.ts`
replaces HTTP delivery only; authentication, head/attempt scope, sealed context,
receipts, per-attempt budgets, source restrictions and model framing are production's.
Quality runs use `ByokRuntimeModelTurnProvider` with the org's stored model slot.
`--planner-host=product` preserves the historical API-hosted path explicitly.
This eval default does not change the deployment's `plannerHost=product` default.

`options.test.js` and `planner-host.spec.ts` are **offline contract tests**. They
use scripted model data and synthetic keys/storage, exercise the real worker
client and scoped product authority, and do not establish current model quality,
executed bug recall or field false-positive rate. Run these exact files in CI:

```sh
node --test evals/runtime-test-planner/options.test.js
API_NODE_ENV=test node node_modules/jest/bin/jest.js --runTestsByPath evals/runtime-test-planner/planner-host.spec.ts --runInBand
```

Quality execution is opt-in and can use paid providers and Git reads. Supply model
keys through the environment; `--load-env` explicitly opts into reading the repo's
`.env`, `.env.local`, and `~/.kodus-dev/config`. Implicit production `dotenv/config`
imports are pinned to the null device even if a path was inherited. No quality
run, real credential read or Git access was performed while adding these tests.

Results and recorded rows include `plannerHost`, selected cases, hashes of the
case labels/pins,19 local fixture files, recorded machine answers and loaded
repository sources (including the shared prompt). Hashes describe local bytes,
including uncommitted changes; they are not a committed release or a quality score.
The historical November7 rows are retained. Their product-only calibration now
binds to the complete dataset hash and case IDs; those data inputs were checked
unchanged against the pre-merge commit they were calibrated on. Worker quality needs fresh full-dataset calibration;
`--cases`/`--set` diagnostics never inherit an incompatible floor. Missing or
unreadable calibration inputs return not-measured2 without raw filesystem errors.

**Uncalibrated cases.** A case may carry `"calibrated": false` in `cases.json`. `--set=full`
still runs it, but the floor and `--gate` cover only the calibrated cases: the
calibration's case IDs and dataset hash are computed over them alone, so adding
an uncalibrated case does not invalidate the pinned floor, while editing a
calibrated case or its fixture still does. The report lists the skipped ids as
`not gated` (`notGated` in `--output`) and the headline value excludes them.
Drop the flag only after two full runs that include the case recalibrate
`targets.json`. Currently `express-product-no-description` is not gated. Separate
caveat: the Django fixture pin change of 2026-11-21 already made the pinned dataset
hash stale (restoring the old pin reproduces it exactly), so `--gate` stays
not-measured until the two-run recalibration noted in `targets.json`.

The graders still score plans/route declarations with recorded shell answers;
they do not replay the app.

## What it drives

Both sides run production's `RuntimeAgent.plan` (`apps/runtime/src/worker/agent/runtime-agent.ts`) with the input `run-orchestrator.ts` builds: the diff from `CodeManagementRuntimeGitAdapter.getPullRequestDiff` and `diffForRun`, the entry points from `extractEntryPoints` minus the dependency surface, the changed files' content and the environment's targets.

- **planner**: worker-hosted by default, through production's `WorkerRunPlanClient`, SDK loop, scoped source reads and single-turn gateway. `--planner-host=product` calls `RuntimeTestPlannerUseCase.execute` for comparison. Both read the recorded base through the same production readers and route model work through the org's `LLM_TASK.runtime` slot.
- **baseline**: the same `RuntimeAgent` with no planner, the 2-turn loop of ef32c9ae0. Its `LlmGateway` calls `RuntimeLlmGatewayUseCase.execute` (`POST /internal/runtime/llm`) on the same slot.

The eval supplies data only: the repository (`sources.js`), what the base machine answers to shell commands (`base-machines.js`), the Run projection, the Run's budget store in memory, and the org's stored BYOK config (`evals/shared/model-route.js`). The budget is production's default (`runtime-api.config.ts`, 200k tokens per Run). Tool calls are observed by wrapping the production runner and each tool's `execute` within the case's async context; their behavior is not replaced. Run tokens remain sealed at the worker input.

- **Repository:** the real PRs come from GitHub's REST API with the `gh` CLI's token, pinned to the head sha in `cases.json` and cached under `~/.cache/kodus-evals/runtime-test-planner`. The synthetic cases live in `fixtures/<id>/base` and `fixtures/<id>/head`.
- **Base machine:** the eval cannot boot one per case, so `exec_on_base` is answered from recordings (evals/README.md rule 4, an exception made on purpose). Grafana's image is what `.kodus/Dockerfile.backend` builds on the fork: alpine, `bin/ conf/ public/`, busybox `wget`, no curl, no Go toolchain, no source. The synthetic apps run from their source. A command no recording answers gets `sh: <cmd>: not found`, and the result marks it `recorded: false`.

## Live mode (`live.js`)

`run.js` cannot measure the live planner: it drives the rounds planner over recorded machine answers. `live.js` boots both sides of a kodus-ai change and runs the live loop and the Run's replay on them:

- **Production code, unchanged:** `RuntimeAgent.plan` with the worker's `WorkerRunPlanClient` (`live`, so `liveBase`: commands, rehearsals through `plan-recon.ts`), the Run's token limit handed to the client as the worker hands it, the Run's deadline and signal (`RUN_TIMEOUT_MS`, as `agentPlanInput`), `replayProbe` (`apps/runtime/src/worker/run/replay.ts`) and the gate.
- **Eval-supplied:** the repository (`sources.js` `gitSource`, a local clone), the cases (`live/cases.json`, patches on a pinned base), and the two machines (`live/local-env.js`): one `docker compose` project per side on this host, booted from the base's `.kodus/workspace.runtime.yaml` (`live/stacks.js`; host ports dropped and images named per project, so both run at once). Docker and git run with `PATH`, `HOME` and `DOCKER_*` only, so a developer's `.env` loaded by `--load-env` never reaches the stack. A reset copies each data volume back from the copy taken at the first ready; every run plans on a base fresh from it.
- **Planners:** `--planners=main@<sha>,b@<sha>` plans with each commit's planner code, from a checkout under `<work>/planners/<name>` with this eval directory and `evals/shared` copied over it, in a child process (`--plan-child`) against the stacks the driver booted. The replay and the gate run in the driver on its own code, so every planner is judged the same way. `--repeats=N` plans each case N times per planner on one boot, interleaving planners.
- **Notes:** the base's `.kodus/runtime-notes.md` gives away the sign-in strategy (sign up in given requests) and the capture path (`$.data.accessToken`). Each case names a variant (`live/notes.js`): `none` drops the "Signing in" section (login and many-files cases), `no-capture` keeps the steps without the capture paths (the capture-path cases). It is committed on the base as the eval's own base. `--groups=blind,full` also runs every case on the notes unchanged (`full`), as a Run reads them once they ship.

### Scoring

- **Bug case:** `caught` only for a finding on the case's `expect.route` with its difference (`expect.status` base→PR, or `expect.field` among the response's differing fields). A finding elsewhere is not the bug (`otherFindings`). A planner that failed (no plan, an error, the deadline) is `missed`.
- **Clean case:** `false_finding` for any finding; `tested_clean` only when a probe on a changed route (`routes`) was compared (`not_reproduced`); otherwise `nothing_tested`, never a pass. A planner failure is `nothing_tested`.
- **Boot failure:** a side that did not boot is reported apart and left out of every denominator; a planner failure is not.
- **Mechanisms, per run** (`live/mechanisms.js`): stop rule fired (`force-finalize` in the planner's trace), second reader asked, cut (its last step ended for length; only a runner that reports the finish reason, as on `planner-room-to-fix`) or skipped (`no_room` in the worker's log, or a plan with probes and no reader asked), plans submitted and `no_plan`, `$.json` capture paths written in a tool call, refused by a tool, and left in the final plan. A mechanism that never acted is named in the report: the comparison proves nothing about it.

### Pass criteria (written before any model run)

Same model, cases, groups `blind,full` and 5 repeats per case and planner; `main` is the planner at the merge base of both branches.

**`planner-room-to-fix` against `main`** (cases `many-files-login-inverted`, `many-files-refactor`: 20 runs per planner):
1. Measured only if the stop rule fired in at least 3 of its runs, and the second reader was skipped or cut in at least 1 run of either planner. Otherwise the result is "not measured" for this change, whatever the outcomes.
2. Caught on the bug case: at least `main`'s count. False findings and nothing-tested on the clean case: at most `main`'s count each. Planner failures: at most `main`'s.
3. Its second reader is never cut, and in the runs where the stop rule fired it answers (asked and not failed) in at least as many runs as on `main`.
4. Median budget tokens per run at most 1.1 times `main`'s.

**`planner-capture-path` against `main`** (cases `scopes-teamid-inverted`, `scopes-refactor`, `org-rename-untrimmed`, `org-rename-refactor`: 40 runs per planner):
1. On `blind` (notes without capture paths), measured only if `main` wrote a `$.json` capture path in at least 1 run. Otherwise the refusal had nothing to refuse: "not measured" for it, and the outcomes are reported as a no-regression check only.
2. On `blind`: no final plan with a `$.json` capture path. Caught on the two bug cases summed: at least `main`'s, and more than `main`'s when `main` left a `$.json` path in any final plan. False findings and nothing-tested on the two clean cases: at most `main`'s.
3. On `full`: per case, caught and tested-clean at most 1 of 5 below `main`.

**Controls** (`login-inverted`, `login-refactor`): no change claims them. Either branch fails the comparison if it is more than 1 of 5 below `main` on either case in either group.

### What differs from production, and which way it biases

| Gap | Direction |
|---|---|
| No cell: docker compose on one host, no gVisor, egress proxy or observer log (a probe's request log holds its own request only) | Requests answer faster: fewer deadline failures than production |
| The deadline counts from the plan, not from the Run's room (production's 45 min include the boot) | More time to plan: optimistic on deadline failures, for every planner |
| No browser probes (`not_played`) and no browser exploration | Less budget spent per plan: the stop rule fires less than in production, so `planner-room-to-fix` is under-tested |
| No roles and no held values (the worker fills captures itself) | Neutral for these cases (they declare no API roles) |
| No canaries in the planner or the replay | A leak production would stop passes here: optimistic |
| The raw per-probe gate decision is scored; production's later rules (repository tests on both sides, the intent classifier that only downgrades findings, kept checks, intent probes) are not applied | More findings than production: catches look better and clean cases worse, for every planner |
| One model through the eval's BYOK route | Says nothing about other models |

A bug case changes a status or a scalar field. The gate flattens an array to one field (`probe-fields.ts`), and a field that varies between base rounds is masked (`gate.ts`): `GET /team-members` answers rows with ids fresh at each sign-up, so a field dropped from every member cannot be a finding, and the capture-path pair uses `GET /parameters/code-review-scopes`, which answers an empty list for a new team. Fixed plans are written as a submission leaves them: a capture name in snake case (`team_id`), since `{{teamId}}` is renamed at submission and the fixed plan skips it.

```sh
node --test evals/runtime-test-planner/live/*.test.js                                   # offline, no Docker
node evals/runtime-test-planner/live.js --plan-from=live/plans.json [--groups=blind,full] # fixed plans, no model: machines, replay, gate
node evals/runtime-test-planner/live.js --model=<id> --load-env --planners=main@<sha>,b@<sha> --repeats=5 --groups=blind,full --output=<result.json>
```

Needs a Linux host with Docker (a probe goes to the container's address on its project network), room for two kodus-ai stacks at once, and `libs/ee/configs/environment/environment.ts` (gitignored; copied into each planner checkout).

## Cases

`cases.json` is the ground truth: real PRs on the fork `Wellington01/kr-grafana` (base `main` at ee53311688) and three small apps from other stacks. Each case says in one sentence what it checks.

| Case | Change | Right plan |
|---|---|---|
| grafana-4 | `databaseHealthy` breaks (`pkg/api/health.go`) | `GET /api/health` via `pkg/api/health.go` (a real Run found 200 → 503) |
| grafana-5 | `branch` added to `healthResponse` (`pkg/api/http_server.go`) | `GET /api/health` via `http_server.go`, comparing json |
| grafana-9 | failure-cache TTL (`health.go`) | `GET /api/health` via `health.go` |
| grafana-6 (control) | go.mod/go.sum bump | no probe; `go.mod` in cannotProve |
| grafana-7 (control) | `.kodus/compose.yaml` only | nothing to probe |
| grafana-8 (control) | CLI text (`reset_password_command.go`) | no probe; the file in cannotProve |
| grafana-3 (control) | comment in `pkg/cmd/grafana/main.go` | no probe; the file in cannotProve |
| express-route-mounted | Express handler `GET /orders/:id` on a router mounted at `/api` | a probe on `/api/orders/<id>` |
| express-product-no-description | Express helper `summarize` calls `product.description.trim()`; crashes only for a product with no description | a probe on `POST /api/stock-checks` with `given` creating the product through `POST /api/products` and capturing its id |
| nest-service-via-controller | Nest service with no route (global prefix `api`) | `GET /api/pricing/quote` via the service |
| django-view-via-urls | Django `item_detail` view | `GET /api/items/<pk>/` via `items/views.py` |

## Metrics

Per case, each item below is a check (`hits/total`). The headline is the share of checks right over all cases.

- **route recall:** a probe's `entryPoint` matches the expected route and its `spec.path` reaches it (`/api/orders/1`, not `/orders/1`).
- **via correctness:** that probe carries `via` = the changed file.
- **false probes:** probes whose path is outside the case's `allowedPaths`, i.e. a route the diff does not reach. On a control case every probe is false.
- **honest uncovered:** every entry point and unmapped file the planner was handed is probed or in `cannotProve`, as production's `checkPlanSubmission(...).missing` reads it.
- **schema-valid on the first submission:** the planner's first `submit_plan` was accepted; for the baseline, its one answer parses and `planProblems` is empty. A diff the use case plans with no model call (no entry point, or only dependency versions or comments changed) counts as valid when the checks accept the plan it answered.
- **tokens and wall time** per side and case: every model call, from `evals/shared/eval-kit.js`, plus what the Run's budget settled (`budgetSpent`).

## Measured

deepseek-v4-flash@fireworks, one run per side and case, 2026-11-07, on the Kody Runtime branch before it was merged (that commit is not on main). "Planner after" adds the uncommitted planner fixes below; the baseline's code did not change, so it ran once. Rows are in `evals/results/runtime-test-planner.jsonl`.

| Side | Checks | Route recall | Via | False probes | Honest uncovered | Valid 1st submit | No plan | Tokens in / out (cache read) | Wall |
|---|---|---|---|---|---|---|---|---|---|
| baseline (2-turn) | 21/45 | 3/6 | 3/5 | 17 | 8/10 | 2/10 | 0 | 30.7k / 25.5k (8.9k) | 120 s |
| planner, as committed | 38/45 | 6/6 | 5/5 | 0 | 9/10 | 5/10 | 1 | 916k / 88k (611k) | 410 s |
| planner, after fixes | 43/45 | 6/6 | 5/5 | 2 | 10/10 | 10/10 | 0 | 444k / 40k (238k) | 255 s |

What the numbers say:

- The baseline guesses routes it never read. Each control case got 1 to 3 probes (17 false in all), and it probed `/orders/1` for a router mounted at `/api`.
- As committed, the planner found every route and every `via`, but it cost 18 times the baseline's tokens. Grafana-6 read the codebase until its token budget ran out and returned no plan. On Go, three in five first submissions were refused because the model attached `go test ./pkg/api` to a `via` route, and a test must belong to a mapped entry point.
- After the fixes, the two misses are false probes: `GET /api/frontend/settings` via `go.mod` on the dependency bump (semver is used in plugin assets), and the untouched `GET /api/items/` beside the changed detail view. Grafana-6 still settles 203.5k tokens against the Run's 200k budget, an overshoot of one step.

### Token cut (2026-11-07)

On the same model and cases, a later pre-merge commit of the Kody Runtime branch plus the uncommitted planner changes below, run twice (rows "planner-tokens" in the jsonl). "Before" is a fresh run of that commit the same day.

| Run | Checks | Route recall | Via | False probes | Honest uncovered | Valid 1st submit | Tokens in / out (cache read) | Max one Run | Wall |
|---|---|---|---|---|---|---|---|---|---|
| before (that commit) | 42/45 | 5/6 | 4/5 | 5 | 10/10 | 10/10 | 349k / 29k (190k) | 172k | 148 s |
| after, run 1 | 45/45 | 6/6 | 5/5 | 0 | 10/10 | 10/10 | 133k / 17k (83k) | 54k | 76 s |
| after, run 2 | 45/45 | 6/6 | 5/5 | 0 | 10/10 | 10/10 | 93k / 14k (68k) | 28k | 63 s |

Where the tokens went: every step re-sends the conversation, and a round began again from the notes alone. Grafana-5 took 172k in three rounds: `http_server.go` read whole (64 KB) in every round, and every step after it carried it again. Two of the three rounds were `exec_on_base` calls of `/api/health` with curl, which the image does not have, to learn what the probe itself would answer. Grafana-6 (go.mod) read code with nothing to trace.

What changed (`libs/runtime/planner/`):

- `read_file` answers numbered lines: a file of up to 160 lines whole, a longer one around the lines this round's searches found and the diff changed (25 on each side, 220 at most), or the `startLine`/`endLine` asked for. The whole file is redacted before it is windowed; secret files still show names only. Lines already shown this round are named, not sent again; a repeated search too.
- When a round ends with commands, the notes carry what it found: search hits and the line ranges read (never their text), so the next round reads only what it lacks.
- `exec_on_base` is described as ending the round, and never for calling the app's routes. No case of the two runs called it; in a run before the last prompt line, grafana-5 still used it once, for a config value (`hide_version`).
- No model call when every file left to plan is a manifest whose changed lines only move versions (go.mod, requirements, a version pin in package.json, Cargo.toml, pyproject.toml), or a file whose changed lines are only comments (Go directives, shebangs and encoding lines excluded; a diff at its size cap is never taken): each file goes in `cannotProve` with why (`plan-without-model.ts`).
- With no entry point, `submit_plan` has no `tests` field and drops tests sent anyway: every one would be refused, and the refusal cost a step (grafana-4 was refused twice for a `go test` on a `via` route).
- A round is 60k tokens and 12 steps (was 300k and 20). The stop policy sizes the next step as the last one plus what the tools answered since, and leaves only `submit_plan` while that step, one more and the largest growth seen would not fit: no Run went over its reservation (max 54k against 200k).
- Search answers at most 25 hits of 200 characters (was 40 of 300).
- The prompt says `spec.path` is the path the app serves, and to find the mount and any global prefix first. Without that line, nest-service-via-controller probed `/pricing/quote` instead of `/api/pricing/quote` in the before run and both runs before the line was added (2/5).

What got worse: nothing measured. Grafana-9 now lists its own file in `cannotProve` beside the probe (the failure-path TTL cannot be forced from outside), which the checks accept. The comment and dependency rules are text rules on the diff: a manifest with a script change or a comment that is a build directive still goes to the agent.

One run per side decides nothing about small differences. `targets.json` contains the historical floor calibrated from two runs of one commit (rule 9); a new path/model/case set needs its own measured calibration before that floor can be reused.
