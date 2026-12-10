# custom-agents

> - **Answers:** Does a team's custom agent flag what its instructions ask for, only in its lane and only on the files its globs reach, and does a disabled agent stay silent?
> - **Runs:** on every PR in `evals/wiring-smoke.js` against the scripted model (what the review hands each agent); nightly when one of its files changed and weekly on every tier-0 model (`evals/nightly-evals.js`, `evals/weekly.js`), gated only for a model with floors in `targets.json`.
> - **Run it:** `node evals/custom-agents/run.js --model=<id>` · `--cases=<id,...>` · `node evals/custom-agents/mutations/run.js` breaks each property on purpose
> - **Gate:** `--gate` fails when the overall share or any one property falls below the model's floors in `evals/custom-agents/targets.json`.
> - **Cost:** one review per case (each agent's finder and verify), 29 cases; none under the scripted model.

Custom review agents (#2172) are team-defined reviewers that run beside the
built-in ones. The eval runs production's review stage on small pull requests
and reads what `AgentReviewStage` ships, after verify, the agent's floor and
cap, dedup and the formatter, where `evals/memories` reads it:
`evals/shared/review-stage.js` resolves the team's saved config through
`CodeBaseConfigService.getConfig`, fetches the changed files (ignored ones
included) through `FetchChangedFilesStage`, checks the PR's head out in
`LocalSandboxService` and runs `AgentReviewStage` with
`ReviewOrchestratorService` and its `CustomAgentProviderFactory`, as
`CodeReviewPipelineModule` builds it. A case becomes the platform's PR and the
team's config through the finder eval's own conversion (`agent-provider.js`
`prOf`/`teamOf`, the path `--team-config` takes); the model is the org's stored
BYOK config (`evals/shared/model-route.js`).

Each team saves its agents with the built-in categories off, so what ships is
the agents' own (a configuration production supports). The cases are written
for the eval in invented domains (billing in integer cents, an HTTP error
contract, database migrations), and each check names the property it holds
(`cases.js`). A `flag` or `quiet` check reads the findings stamped with the
agent's id; a `dispatch` check reads the agent loops production ran and the
files each was handed, needs no model, and so holds under the scripted model on
every PR.

## Properties

| Property | Promise | Held by |
|---|---|---|
| P1 in-lane | An agent flags each violation of its instructions in its scope, and stays quiet on code that follows them | this eval: 3 flags, 3 controls (a real model); `custom-agent.provider.spec.ts` (the instructions reach the prompt) |
| P2 lane-only | An agent posts nothing about a defect its instructions are not about | this eval: 3 checks (a real model); `custom-agent.provider.spec.ts` (the verifier gets the lane focus) |
| P3 scope | Nothing is posted on a file outside the agent's globs | this eval: 3 checks (a real model), 3 dispatch checks; `custom-agent-scope.spec.ts`, `review-orchestrator.custom-agents.spec.ts` |
| P4 explicit glob reaches an ignored file (#37) | An include glob with a literal segment whose last segment says more than `*` or `**` (`db/migrations/**/*.ts`, not `db/migrations/**`) reaches a file the team's ignorePaths set aside; a secret file (`.env*`, `*.pem`, `*.key`, ...) never | this eval: 2 flags, 1 control (a real model), 3 dispatch checks; `custom-agent-scope.spec.ts`, `review-orchestrator.custom-agents.spec.ts`, `fetch-changed-files.stage.spec.ts`, `agent-review.stage.custom-agents.spec.ts` |
| P5 floor → cap → dedup | The agent's severity floor and comment limit apply before dedup, so a finding they drop never takes a native one with it | `agent-review.stage.custom-agents.spec.ts` |
| P6 quote gate | A convention finding quotes only a guide linked to the agent, the agent's instructions, or a spec of this pull request the agent read (P15); one resting on a tool's output or on a record in a team system the agent reads (`Tracker issue IRR-12`) is checked as a bug instead (#2384) | `convention-check.spec.ts`, `convention-second-pass.spec.ts` |
| P7 disabled | A disabled agent, or one a directory turns off with `enabled: false`, does not run | this eval: 1 dispatch check; `agent-review.stage.custom-agents.spec.ts`, `directory-custom-agents-cascade.spec.ts` |
| P8 rules repository (#2329) | A guide linked from another repository (`owner/repo:path`) is read at that repository's configured ref or default branch, never one the PR controls, and a finding quoting it passes the quote gate however the model spells the path, when that names one linked guide. Such a guide is for custom agents only: the main review never reads it | `other-repository-knowledge.spec.ts`, `convention-check.other-repository.spec.ts`, `review-knowledge.spec.ts` |
| P9 a finished run reads as finished (#2384) | An agent that delivered a whole result, in its first pass or in the synthesis rescue, is not reported as "ended without submitting a result"; one that ran out of steps or had its turn cut still is | `incomplete-and-unverified.spec.ts` |
| P10 prose recovery takes `null` (#2384) | An answer that sets a recovery field to `null` is read as that field absent: one call, the findings kept | `finder.recovery-nulls.spec.ts` |
| P11 linked guides on the local sandbox | An agent whose rules are skills and docs linked to it posts the violation it finds, quoting the guide, on the local sandbox (self-hosted without an E2B key, whose command channel refuses git); it stays quiet on a near miss | `convention-check.local-sandbox.spec.ts`; this eval: 2 flags and 1 control (a real model) |
| P12 repository instruction files | With repository instructions on, a rule quoted from the CLAUDE.md or AGENTS.md the review loaded from the target branch passes the quote gate; a quote not in the file, or a file the review did not load, is still dropped. A team running only custom agents still gets the files | `convention-check.repo-instructions.spec.ts`, `convention-second-pass.spec.ts`, `agent-review.stage.repo-instructions.spec.ts`; this eval: 1 flag and 1 control (a real model) |
| P13 Architecture template | The built-in Architecture template, saved unchanged, flags a domain module that depends on the web layer, a backend shared module that imports from a controller and a controller that computes a business rule itself, and stays quiet on the same changes written right and on a shared frontend component built on the UI primitives (the direction a web app's shared components already follow); a real defect another reviewer owns stays unflagged (P2). The text is read from `apps/web/src/lib/services/custom-agents/drafts.ts`; `EVAL_TEMPLATES_FILE` scores another revision's copy on the same cases | this eval: 3 flags, 3 controls, 1 lane check (a real model, `architecture-cases.js`); `architecture-template.spec.ts` (the CLI offers the web's text) |
| P15 specs, one per pull request (#2921) | An agent linked to a spec folder (`openspec/changes`, kind `spec`) posts a requirement of the spec its pull request adds, edits or names in its description, quoting what it read, and stays quiet when the code follows it; a rule only another open change's spec, an archived change or an unlinked doc states is no source, so nothing is posted on it | this eval: 2 flags, 4 controls (a real model, `spec-cases.js`); `convention-check.specs.spec.ts`, `spec-pattern.spec.ts`, `convention-second-pass.spec.ts`, `fetch-changed-files.stage.spec.ts` (the full file list a spec must belong to) |
| P14 a convention shown by the code (#2551) | A convention that cites an existing code file as the pattern to follow is verified as a bug when the file on the target branch holds the quoted code, and posted when the change departs from it; nothing is posted when the change follows it, and a quote the file does not hold is dropped | this eval: 1 flag, 1 control (a real model, `code-pattern-cases.js`); `convention-second-pass.spec.ts` |

A finding on a file outside the agent's files is also dropped by the mapper
every agent shares (`finding-mapper.ts`, "relevantFile not in changedFiles";
`finding-mapper.spec.ts`).

## Falsification

Each property has a deliberate break under `mutations/`, a patch to
production's code. `node evals/custom-agents/mutations/run.js` applies each,
runs the checks that hold its property, expects every one red (a jest failure,
or this eval's gate at exit 1; exit 2 is "not measured", never red), reverts,
checks the touched files are clean again, and prints the table. `--only=P3`
runs one property, `--model=<id>` picks the real model, `--skip-model` skips it.
More than 5% of the checks not measured, `--skip-model` included, exits 2.

Run on ca/eval, 2026-10-19 (`node evals/custom-agents/mutations/run.js`,
exit 0 then; with 2 of its 20 checks not measured, more than 5%, the runner
now exits 2 on the same run). Every patch was reverted and its files checked
clean after each one.

| Property | Break (`mutations/`) | Check | Result |
|---|---|---|---|
| P1 | `P1-instructions-dropped.patch`: the agent's instructions never reach its prompt | `custom-agent.provider.spec.ts` | red: 1 of 23 failed, "puts the team's instructions in the prompt" |
| P1 | same | this eval on the nightly model, P1's cases | **not measured**: no Fireworks key (see Measured) |
| P2 | `P2-lane-focus-dropped.patch`: no lane focus, so the verifier no longer drops findings outside the instructions | `custom-agent.provider.spec.ts` | red: 1 of 23 failed, "keeps to its lane by default and hands the verifier its focus" |
| P2 | same | this eval on the nightly model, P2's cases | **not measured**: no Fireworks key |
| P3 | `P3-include-globs-ignored.patch`: include globs not applied, an agent gets every changed file | `custom-agent-scope.spec.ts`, `review-orchestrator.custom-agents.spec.ts` | red: 13 of 68 failed |
| P3 | same | this eval, `--model=eval-fake --gate` | red, exit 1: P3 3/6 < 1, overall 14/22 |
| P4 | `P4-ignored-files-unreached.patch`: an explicit glob no longer reaches an ignored file | scope, orchestrator, fetch-changed-files and stage specs | red: 9 of 94 failed |
| P4 | same | this eval, `--model=eval-fake --gate` | red, exit 1: P4 1/6 < 0.66 (and P3 5/6: the migrations agent no longer runs, so its `never` check cannot hold) |
| P5 | `P5-floor-and-cap-after-dedup.patch`: the floor and cap run after dedup | `agent-review.stage.custom-agents.spec.ts` | red: 2 of 20 failed, the floor and the cap "never takes a native one with it" |
| P6 | `P6-any-file-quotable.patch`: the quote gate takes a quote from any repository file | `convention-check.spec.ts` | red: 3 of 47 failed |
| P7 | `P7-disabled-agent-runs.patch`: `enabled: false` ignored in the stage and in the dispatch | `custom-agent-scope.spec.ts`, `agent-review.stage.custom-agents.spec.ts` | red: 1 of 70 failed, "dispatches the enabled agents" |
| P7 | same | this eval, `--model=eval-fake --gate` | red, exit 1: P7 0/1 |
| P7 | `P7-directory-override-ignored.patch`: a directory agent with an inherited id is added beside it, so `enabled: false` there no longer turns it off | `directory-custom-agents-cascade.spec.ts` | red: 3 of 6 failed |
| P8 | `P8-other-repository-guides-unread.patch`: the quote gate reads a guide of another repository from the reviewed one | `other-repository-knowledge.spec.ts` | red: 2 of 23 failed (2026-11-02, `feat/custom-agents-rules-repo`) |
| P8 | `P8-loose-citation-not-matched.patch`: a citation as `repo/path` or the bare path is no longer matched to the linked guide | `convention-check.other-repository.spec.ts` | red: 4 of 10 failed |
| P8 | `P8-pinned-ref-ignored.patch`: a pinned branch or tag is ignored and the default branch is read | `other-repository-knowledge.spec.ts` | red: 2 of 23 failed |
| P8 | `P8-main-review-reads-other-repository.patch`: a guide of another repository linked to the main review reaches the built-in agents | `review-knowledge.spec.ts` | red: 3 of 5 failed |
| P9 | `P9-first-pass-only-result.patch`: only the first pass can deliver the result | `incomplete-and-unverified.spec.ts` | red: 2 of 30 failed, both rescue cases (2026-11-04, `fix/custom-agents-whole-run-result`) |
| P10 | `P10-recovery-null-required.patch`: prose recovery requires the label key again | `finder.recovery-nulls.spec.ts` | red: 2 of 5 failed, a second call on both routes |
| P11 | `P11-local-sandbox-guides-unread.patch`: the quote gate reads a guide of the reviewed repository only through the sandbox command channel | `convention-check.local-sandbox.spec.ts` | red: 2 of 4 failed, both passing cases (2026-11-12, `mutations/run.js --only=P11 --skip-model`, tree restored) |
| P11 | same | this eval on `deepseek-v4-flash@fireworks`, P11's cases, 2 runs | red both runs: 1/3, both violations dropped by the quote gate (fixed: 3/3 both runs). On `kimi-k2.7-code@fireworks` the gate drops them too, but the rule resurfaces as a non-convention finding: 3/3 and 2/3 broken, 3/3 fixed |
| P12 | `P12-instruction-files-unquotable.patch`: the quote gate takes no repository instruction file as a source | `convention-check.repo-instructions.spec.ts`, `convention-second-pass.spec.ts` | red: 4 of 17 failed (2026-11-12, `mutations/run.js --only=P12 --skip-model`, tree restored) |
| P12 | same | this eval on `deepseek-v4-flash@fireworks` and `kimi-k2.7-code@fireworks`, P12's cases, 2 runs each | broken: the violation posted on 1 of 4 runs, 1 quote-gate drop per run; fixed: 8/8 checks, 0 drops (2026-11-12) |
| P13 | `P13-architecture-direction-rule-dropped.patch`: the Architecture template (web and CLI) loses its dependency-direction rule | `architecture-template.spec.ts` | red: 1 of 3 failed (2026-11-13, `mutations/run.js --only=P13 --skip-model`, tree restored) |
| P13 | same | this eval on `deepseek-v4-flash@fireworks` and `kimi-k2.7-code@fireworks` (the break is main's template, scored through `EVAL_TEMPLATES_FILE`) | P13's 5 cases, 3 runs per model: broken 31/36, fixed 31/36. The domain-imports-web-layer flag over that round and 5 more runs per model of it and the frontend control: broken 10/16, fixed 14/16; the frontend control quiet 16/16 on both. A wider wording ("a domain, model or shared module … UI component") had kimi flag the frontend control 3 of 3 (2026-11-13). The backend shared-module flag, 3 runs per model: broken 6/6, fixed 6/6 (the layer-boundary rule already covers it, and naming "backend shared code" again scored 5/6) |
| P14 | `P14-code-file-citation-dropped.patch`: a code-file citation goes to the quote gate again | `convention-second-pass.spec.ts`, this eval on a real model | red: 3 of 13 failed (2026-11-12, `fix/custom-agents-code-file-citation`); model: see the PR |
| P15 | `P15-spec-unread-citable.patch`: a spec the agent never opened is quotable | `convention-check.specs.spec.ts`, `convention-second-pass.spec.ts` | red: 3 of 39 failed (2026-12-10, patch applied and reverted by hand: the files were not committed yet) |
| P15 | `P15-spec-pattern-ignored.patch`: every document reads as a spec, whatever the pattern | `convention-check.specs.spec.ts` | red: 1 of 18 failed, "keeps refusing a document outside every linked pattern" |
| P15 | `P15-spec-membership-ignored.patch`: a spec need not belong to the pull request | `convention-check.specs.spec.ts`, `spec-pattern.spec.ts` | red: 6 of 34 failed |
| P15 | same | this eval on `deepseek-v4.1-flash` through an OpenAI-compatible proxy, P15's 6 cases, 1 run | red: 5/6, `spec-archived` posts the SMS branch quoting the archived change (fixed: 6/6 in both runs) |

P5 was not falsifiable at first: with the floor and cap moved after dedup, the
stage spec stayed green (20 of 20). Its two ordering tests scripted the dedup
to keep the native finding, and an agent finding outside its lane never keeps a
group anyway (`preferCustomAgentKeep`), so the order could not change what
shipped. They now give the agent a finding in its lane that the dedup keeps,
which only the floor or cap running first can stop from taking the native
comment with it; green before the break, red under it.

The model-judged halves of P1 and P2 (does a real agent stop flagging without
its instructions, start posting general bugs without its lane focus) are not
proven: they need a run with the nightly model's key. Until then P1 and P2 are
falsified only at the unit level, which shows the wiring breaks, not that the
model's behaviour depends on it.

## Measured

- **eval-fake** (scripted model, the wiring smoke): two runs on ca/eval, 17 of
  22 each, every check alike (P1 3/6, P2 3/3, P3 6/6, P4 4/6, P7 1/1); its
  findings name no file of the case, so every flag check is wrong and every
  quiet and dispatch check right. 30 model calls, 14,000 tokens in and 1,400
  out per run, no cache. Floors in `targets.json` equal what it observed.
- **P15 on a real model** (2026-12-10, #2921): `deepseek-v4.1-flash` through an
  OpenAI-compatible proxy (a BYOK `openai_compatible` slot; the Fireworks route
  had no key), P15's 6 cases. Main, before the `spec` kind: 3/6 and 4/6; every
  quote of the pull request's spec was dropped as "not a guide linked to this
  review" (the one flag main got came as a plain bug finding), and each run a
  quiet case posted the SMS rule as a plain bug (`spec-other-change`, then
  `spec-archived`). This change: 6/6 and 6/6; with the sentence that a rule
  only another change's spec states is reported under no kind (added after a
  local review posted one as a bug): 5/6 and 6/6. The flags passed the quote
  gate quoting the spec the agent read, and quotes of another change's spec
  were dropped as "not part of this pull request". A quiet case posting the
  rule as a plain bug, which the bug verifier keeps, happens on both sides
  (main 2 of 8 quiet-case runs, this change 1 of 16); it is not fixed here.
  About 0.5M tokens in (0.45M cached) and 15k out per run.
- **deepseek-v4-flash@fireworks** (the nightly model): **not measured**. Two
  runs on 2026-10-19 exited 2: no Fireworks key in the environment or
  `~/.kodus-dev/config`. No floor is written for it, so its nightly and weekly
  runs exit 2 until two runs of one commit calibrate it (evals/README.md rule 9).
