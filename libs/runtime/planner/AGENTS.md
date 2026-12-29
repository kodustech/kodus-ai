# libs/runtime/planner

The shared core of a Run's test planner (ADR-069): an agent that reads the repository at the Run's base and head through a `RepoReader` and submits the probes to run, plus the diffs it plans with no model call. It runs where `RUNTIME_PLANNER_HOST` says: in the product API (`libs/runtime/api/application/use-cases/test-planner.use-case.ts`, the default) or in the runtime-worker (`apps/runtime/src/worker/agent/worker-plan-client.ts`). See [`libs/runtime/README.md`](../README.md) "planner".

## Owns
- The agent: `test-planner.agent.ts` `planTests`, `testPlannerTools`, `testPlannerPrompt`, `testPlannerSystemPrompt`, `TEST_PLANNER_LIMITS`, `TEST_PLANNER_VERSION`, and the tools `submit_plan`, `exec_on_base`, `browser_explore`.
- The intent author (docs/runtime/intent-oracle.md): `intent-author.ts` `intentAuthorMessages` (one turn, the PR's title, description and linked tasks and the diff's HTTP routes as untrusted data), `checkIntentProbes` (a quote must be a substring of its source, whitespace normalized; assertions outside the closed set are dropped; ids `intent-<n>`; a probe dropped only for a request value its source never gives is also kept in `rules`, ids `intent-rule-<n>`, never from Kody's summary), `requestTemplatesOf` (the planner's requests to the diff's routes, shape only: never `expected`, `purpose`, assertions or claims, never a credential header), `isIntentAnswer` and `INTENT_AUTHOR_RETRY` (the worker's one retry), `repairable` with `intentRepairMessage` and `withRepairedProbes` (the worker's one repair turn: probes refused for their shape asked again with the checks' reasons, never a quote, source, invented-value or cap guard; a repair that changes the quote or source, or asserts only a status its sentence never names, is refused), `hasStatedIntent`, `authorTextOf` (a description without Kody's summary: empty when the body is only that summary), `statedIntentSources` (with no author text and no task, the summary's text as the `kody-summary` source, which never explains a difference), `INTENT_AUTHOR_LIMITS`, `INTENT_AUTHOR_VERSION`. The worker makes the call (`apps/runtime/src/worker/intent/intent-author.ts`).
- The second reader of a live plan: `plan-challenger.ts` `planChallengePrompt`, `planGapsOf`, `PLAN_CHALLENGE_LIMITS`. One turn with no tool, asked at most `asks` times from `submit_plan` after the checks and the rehearsal pass: it sees the diff, the PR's words, the probes and what base answered, never the planner's reasoning, and its questions go back to the planner once. It never decides a verdict (docs/runtime/intent-oracle.md, decision 4). A turn that fails, times out or is not JSON leaves the plan as it was, logged as the `run.plan.step` tool `challenge_plan` with `isError`; the plan it questioned stands when the try after it is refused. Its tokens count in the plan's.
- Plans without a model: `plan-without-model.ts` `planWithoutModel` (only dependency versions or only comments move; each file goes in `cannotProve`).
- How an earlier Run signed in: `known-access.ts` `accessProvedBy` (the given requests and session headers of a rehearsal base let in, as structure only: a name is kept only when a sign-in uses its words (`isKnownName`), every value but a `{{name}}` slot is a marker of its kind, names and paths are bounded, and one with a role, or with text the redaction masks, is not kept), `readKnownAccess` (the same rules on a stored row, so what the prompt shows never holds the plan's own text), `knownAccessForPrompt`. One per environment in `runtime.runtime_known_access` (worker `run/pg-known-access.ts`), saved as soon as a rehearsal proves it, so a Run that ends on its budget still leaves it. A hint: the rehearsal plays it again. Never read or kept for an unreviewed PR.
- Bounded repository reads: `repo-reader.ts` `RepoReader` (with an optional `readMany`, at most `READ_MANY_MAX` paths a call), `repoPath`, `READ_LIMITS`, secret files and assignments masked (`isSecretFile`, `redactForModel`, `modelView`); `file-window.ts` windows of numbered lines (`windowedView`, `WINDOW_LIMITS`); `code-search.ts` `searchCode`, a literal grep (`SEARCH_LIMITS`).
- The environment's notes for the planner: the recipe's `notes` (`protocol/recipe.ts`, handed over as `LivePlanner.recipeNotes`), else `environment-notes.ts` `readEnvironmentNotes` (`.kodus/runtime-notes.md` at the base commit, redacted through `modelView`, at most `ENVIRONMENT_NOTES_LIMITS.promptChars`), carried in every round's prompt as data. A read failure plans without them.
- The change brief: `change-brief.ts` `readChangeBrief` (at the base commit: directory listings from the changed files up to the root, their last commits through `RepoReader.history`, tests named after them) and `briefForPrompt`, inside `BRIEF_LIMITS.chars` with the PR's own words (`RunPlanRequest.pullRequest`) and the recipe (`howItRuns`). Round 0 carries it all, later rounds only the PR's words. It knows no language or framework: never add a list of either. A part that cannot be read is "not known", never a failed plan.
- What a Run's rounds share of the entry finder: every round runs it again (no answer is reused). The commit graph is `import-graph/reach.ts`'s process-wide `ImportGraphCache`, keyed `<org>/<repo>@<base>` by `planTests` from `TestPlannerInput.organizationId` (the API's Run token claims, the worker's Run record; never the request body), so later rounds and later Runs of the same org on the same base start warm, and another org never shares it. `run-file-texts.ts` `RunFileTexts` keeps the file texts a Run read, per organization, Run, repository, base and head, base and head apart (`FileTexts`): a text it holds is never asked of the platform again and spends none of the round's reads or calls, as a warm graph node never did. Bounded by `RUN_FILE_TEXTS_LIMITS` (8 Runs, 4 MiB each, 45 min); the API use case holds one, and drops a Run's texts after its last round and on a round that fails for good.
- Routes reaching a changed file through imports: `import-graph/` ([its AGENTS.md](import-graph/AGENTS.md)); `planTests` hands the prompt both the graph's routes and the entry finder's candidates (`entriesForPrompt`: the route that calls the changed function first, with its emulator path), and the nudge to explore quotes the best one (`firstCandidateOf`).

## Does not own
- Git credentials, model slots and BYOK: the caller hands an `AgentRunner` and the readers (the API's `GitRepoReader`, the worker's planner-source client).
- The plan contract and its checks: `libs/runtime/contracts/run-plan.ts` (`checkPlanSubmission`, `RUN_PLAN_LIMITS`).
- Running the planned probes and deciding: the runtime-worker and `libs/runtime/gate`.

## Rules and limits
- No import of `api/`, the recipe author, `@libs/llm`, Nest, `fs` or `child_process` (`planner-boundary.spec.ts`).
- Nothing of the repository is executed, and no pattern is compiled from model text, so a search cannot hang.
- Every read is bounded (bytes, count, time) and passes `redactForModel` before the model sees it.
- The planner reads the PR's title and description to choose what to exercise, never what to expect. It never gets a linked task (on a public repository anyone writes an issue, and this agent runs commands on the base machine) nor Kody's PR summary (written from the diff).
- The intent author never reads the diff, a changed file or the repository (`planner-boundary.spec.ts`): a planner that reads the code copies the bug. A change to its prompt or checks bumps `INTENT_AUTHOR_VERSION`.
- The import graph's route is a hint, never the answer (the prompt says so, and says a workspace package imported by name is in-repo code). A round-0 plan with no probe, while a route reaches the changed code and `exec_on_base` is available, is sent back once to explore on the base machine (`exploreNudged`); the next submission stands. A first submission keeps room for one fix step (the stop policy reserves three steps before it, two after a refusal).
- Budgets: round 0 (reads the code) `TEST_PLANNER_LIMITS.maxTokens` 80k and 20 steps; rounds 1 and 2 (start from notes) `laterRoundTokens` 50k and 12 steps (`plannerRoundTokens`). The three are 180k, inside a Run's default 400k; a PR's default is three Runs (1.2M).
- A live plan (`LivePlanner`, only with `RUNTIME_PLANNER_HOST=worker` and never for an unreviewed PR): the planner is one conversation with the base machine. `browser_explore` answers in place too (`LivePlanner.browse`, `liveExplorations`): ending the round restarted the plan from notes, which read the same code again and spent the Run's tokens. `exec_on_base` answers in place (`liveCommands`, `liveCommandsPerCall`), and `submit_plan` plays each http probe on base with its given requests (`liveRehearsals`) and sends the doubts back while commands are still there. The status first predicted per probe id still stands. `livePlanTokens` stays under what the Run may spend because the gateway reserves a turn by its bytes. Without it (the product host) commands end the round, as before.
- `RepoReader.grep` is optional: a reader that searches the whole commit where it is kept (the base machine, `claim.source`) names the files that hold the text, and `searchCode` reads only those, hides their secrets and picks the lines. A truncated answer to a search with no path is completed with the changed files' directories. Null means it cannot now, and the search reads the files it can.
- A change to the prompt, tools or limits bumps `TEST_PLANNER_VERSION`; the Run records it. It touches the review pipeline: carry eval evidence (root `AGENTS.md`, docs/runtime/planner-eval.md).
- The README's note that moving the loop to the worker "requires a gateway contract" is stale: the worker host and the model-turn gateway exist.

## Where new code goes
- A new tool: `testPlannerTools`, with its bound in `TEST_PLANNER_LIMITS` and a case in `test-planner.agent.spec.ts`; `planner-parity.spec.ts` checks the API's re-export answers the same.
- A new no-model rule: `plan-without-model.ts`.
- A new question a planner asks of a change: `RISKS` in `test-planner.agent.ts`, in no language or framework's words, and only one a request from outside can answer.

## Tests
- `node node_modules/jest/bin/jest.js --runInBand libs/runtime/planner` (pure, a scripted `AgentRunner`).

<!-- module-map:start (generated by scripts/runtime/module-docs.mjs; do not edit) -->

## Module map

Files (13, tests apart): `change-brief.ts`, `code-search.ts`, `environment-notes.ts`, `file-window.ts`, `index.ts`, `intent-author.ts`, `known-access.ts`, `near-quote.ts`, `plan-challenger.ts`, `plan-without-model.ts`, `repo-reader.ts`, `run-file-texts.ts`, `test-planner.agent.ts`

Imports these Runtime modules:

- [`libs/runtime/contracts`](../contracts/AGENTS.md)
- [`libs/runtime/entry-points`](../entry-points/AGENTS.md)
- [`libs/runtime/planner/import-graph`](import-graph/AGENTS.md)
- [`libs/runtime/probe`](../probe/AGENTS.md)
- [`libs/runtime/redaction`](../redaction/AGENTS.md)
- [`libs/runtime/run`](../run/AGENTS.md)

Imported by:

- [`apps/runtime/src/worker/agent`](../../../apps/runtime/src/worker/agent/AGENTS.md)
- [`apps/runtime/src/worker/intent`](../../../apps/runtime/src/worker/intent/AGENTS.md)
- [`apps/runtime/src/worker/run`](../../../apps/runtime/src/worker/run/AGENTS.md)
- [`libs/runtime/api/application`](../api/application/AGENTS.md)
- [`libs/runtime/api/application/e2e-repair`](../api/application/e2e-repair/AGENTS.md)
- [`libs/runtime/api/application/recipe-author`](../api/application/recipe-author/AGENTS.md)
- [`libs/runtime/api/application/use-cases`](../api/application/use-cases/AGENTS.md)
- [`libs/runtime/planner/import-graph`](import-graph/AGENTS.md)

<!-- module-map:end -->
