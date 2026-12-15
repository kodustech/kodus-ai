# Explain the red (design, not built)

Status: design only, nothing below is built. It explains, in one line with citations, why a suite test the PR
caused fails, and abstains when the evidence does not support an answer.

Grounded in: docs/runtime/e2e-suites.md (9, 10, 13), libs/runtime/suite/{classifier,report}.ts, apps/runtime/src/worker/suite/suite-engine.ts, libs/runtime-publish/application/publish-suite-check.use-case.ts, libs/runtime/telemetry/telemetry-guard.ts, libs/runtime/redaction/redaction.ts, libs/runtime/api/application/llm-run-budget.ts. The plug-in points were read, not every file; anything not read is marked unverified.

## 1. Where it plugs in

**Hard constraint (docs 13):** the suite shard and worker host get no LLM token and no Kodus credentials. So the explainer must NOT run in `suite-engine.ts`. It runs in the control plane, after the engine has concluded, as an asynchronous enrichment.

- **Trigger:** `suite-engine.ts` `conclude()` (line ~438) already returns `classification` (from `classifyFailures`, `libs/runtime/suite/classifier.ts`). That result is stored in the result rows. After the verdict is stored and the first check update has been published, enqueue a new event `RuntimeSuiteExplainRequested { suiteRunId }`. The pattern to copy is `SUITE_PUBLISH_EVENT` and `suitePublishKey` (`libs/runtime/run`), idempotent per key. Unverified: the exact broker wiring.
- **Service:** a new `SuiteExplainerService` in `libs/runtime/api/application/` (next to `pr-author-description.service.ts` and `failure-context.ts`, which I take to be the existing LLM-calling analogs; unverified). Model calls must go through the existing gateway and budget: `withReservation` / `reservationFor` with task `suite_explain` (`llm-run-budget.ts`), `orgLlmBudget` for the org's daily cap.
- **Publish:** a new phase of `PublishSuiteCheckUseCase` (`libs/runtime-publish/application/publish-suite-check.use-case.ts`). It rewrites the check via `renderSuiteCheckOutput` (`render-suite-check.ts`) and `buildSuiteReport` (`report.ts`), in the same check slot, ordered by `PullRequestCheckSlotStore`. Add `explanation?: { rootCause, confidence, cites[] }` to `SuiteAnnotation` and a per-class summary row. The annotation message stays capped (`ANNOTATION_MESSAGE_MAX` 400): put the explanation first, the raw error second, and the long form in the check text.
- **Run mode:** the `e2e_regression` Finding (10.2) gets the explanation as an optional field.

**Inputs per failed test (all read from stored data, none from the host):**
- `errorSignature`, the error text and stack (PR attempt 1, PR re-run, main re-run), `timedOut`, and the class from `classifyFailures`.
- `baseDrift` and `mergeBase` versus `mainSha`.
- The PR diff, trimmed to files the spec reached. This needs the coverage map (`pg-suite-coverage-maps`, `suite/select.ts` `reachedBy`). If there is no map (`selection.reachUnknown`), send only the changed files' names and the spec's own source.
- The spec source (bounded).
- Optionally, for step 2: a screenshot and the trace summary from the `suite-artifact` evidence (`evidence.ts`, `suiteArtifactKey`, `signEvidenceUrl`). Text only in step 1.

**Redaction, in order:**
1. `redactPatterns` (`libs/runtime/redaction`) plus `scrubText` / `TELEMETRY_SECRET_SHAPES` (`telemetry-guard.ts`: placeholders `kph_`, canaries `npm_` / `kdx_live_` / `seed_`, team keys, bearer tokens, JWTs, URL credentials), applied to every string before it is sent.
2. Sealed-secret values never reach the control plane, because only placeholders exist there.
3. If any canary shape is found in an input, drop that input and record `inputs_dropped`.
4. **Never send** screenshots or videos in v1. They can show rendered customer data (13: "a video or screenshot can show a rendered secret"). In step 2 only, screenshots may go to the model if the org has opted in and the image passed the existing evidence redaction (S-51). Unverified: whether that redaction covers pixels at all. Default to no.
5. Never send env values, repo files outside the diff and the spec, or other specs' output.

## 2. Output contract

Per failed test (the key is `testKey(spec, title)`):
```
{ cause: string ≤ 280 chars, 1 paragraph,
  confidence: 'high'|'medium'|'low'|'insufficient',
  cites: [{ kind: 'error_pr'|'error_main'|'diff_hunk'|'coverage'|'spec_line'|'artifact', ref }],  // ≥1 required unless insufficient
  suspectFiles?: string[] (must appear in the diff),
  nextStep?: string }
```
- Validate with a schema (zod). A claim with no `cite` that resolves to an input we actually sent is rewritten to `insufficient`. File paths and lines in `cites` are verified against the diff and the stored error text in code, not by the model.
- **Say "not enough evidence"** when: no diff reached the spec (`reachUnknown` and no changed file in the stack); the PR and main errors are identical text; the error is a bare timeout; the model's confidence is low; or the citation check fails. The check text then reads "Kody could not determine the cause from the available evidence". Nothing invented.
- **Which classes:**
  - `regression` (caused by the PR): yes, the main value. Both sides' errors, the diff and the coverage are all available.
  - `pre_existing` and `pre_existing_changed`: yes, but short ("fails on main with the same error; PR does not touch these files") and mostly template-derived. For `pre_existing_changed`, explain the delta between the two errors.
  - `flaky`: no LLM in v1. Show the pass-on-retry fact and the flake rate (9.6) in a template. An LLM guess of "race condition" is the likeliest hallucination, with no evidence to cite.
  - `infra`, `unclassified` and `failed_unconfirmed`: no LLM. The classifier explicitly never reads error text with a model (9.2). The explainer is only attached to the verdict and never changes class, conclusion or gate.

## 3. Cost and latency

- **Never in the critical path.** The check closes with its conclusion first; the explanation is a second update of the same check. If the explainer fails, times out or is refused by the budget, the check simply has no explanation. Reuse `RERUN_BUDGET`-style caps.
- **LLM calls:** one call per run batching up to 5 regressions (shared diff context), plus one call per additional batch. Cap 3 calls per suite run (≤15 explained tests). Rest: "not explained (cap)". Pre-existing explanations are templated, so 0 calls.
- **Tokens:** input cap about 12k per call (diff hunks of reached files, errors cut to 2k chars, spec source cut). Output cap about 800 tokens. Reuse the existing model-input byte cap (`model-input-bytes.ts`).
- **Budget:** `withReservation` under the Run's and org's scopes, task `suite_explain`; refusal (`reserved: false`) means skip silently. `onFailure: 'count_reserved'` as the other callers do.
- **Timeout:** 60 s per call, 90 s total, one retry on a transient error only. Skip when the suite run is `cancelled` or `timed_out`.
- **Cost estimate (unverified, depends on model):** about $0.01 to $0.05 per red PR with a mid-tier model. A green PR costs 0.
- A PR that is re-pushed cancels pending explain events (use the same key logic as `suitePublishKey`, with the sha).

## 4. Measure before shipping

- **Eval set:** past suite runs from the stored rows (`pg-suite-runs`, results, main re-run results) where the class is `regression`, plus the dev corpus (kr-shop and kr-mono). Aim for 60+ cases: 40 `regression`, 15 `pre_existing`, 5 with deliberately missing evidence. Label by hand (the fixing commit is ground truth: what the follow-up PR changed). No customer data in fixtures: synthetic or dev-env repos only.
- **Metrics:**
  - Root-cause accuracy on the regression subset ≥ 85% (Google reports 90% on 71 cases), judged by a human on 100% of the set. A model judge only after it is validated against human labels (eval-audit / validate-evaluator).
  - Citation validity 100% (every cite resolves; checked in code).
  - Abstention precision: on the no-evidence cases, ≥ 90% return `insufficient`. A wrong confident answer is worse than an abstention, so report a "confidently wrong" rate and gate on ≤ 5%.
  - Median latency after the verdict, and tokens per run.
- **Feedback signal:** GitHub check runs support only links and annotations, not buttons (unverified for Kody's current rendering). Put a "Was this explanation helpful? 👍 / 👎" link in the check text pointing to a signed Kody endpoint (the web Run page, `signEvidenceUrl`-style), storing `{suiteRunId, specKey, explanationId, vote}`. Track not-helpful rate; target below Google's 5.8%. Also log "explanation shown then PR fixed in the files named in `suspectFiles`" as an implicit positive.

## 5. Risks and mitigations

| Risk | Mitigation |
|---|---|
| Hallucinated cause | Mandatory resolvable cites checked in code, abstention path, confidence enum, eval gate above, never changes class or gate |
| Customer data or secrets leaving | Control-plane only, text only in v1, `redactPatterns` plus `scrubText`, canary-drop, no screenshots by default, telemetry guard on logs and spans (never log the prompt or output beyond ids and sizes, per "Never in telemetry") |
| Prompt injection from test output or the PR's code (PR code is untrusted, doc 13) | Put test output, diff and spec in delimited data blocks; instruct the model that they are data; no tools, no URLs fetched, no links rendered; output is schema-validated plain text; strip markdown, links and `@mentions` before publishing (GitHub notifies `@name`); length cap |
| Fork PR | Same approval gate as the suite (13); never explain before it |
| Misleading on `baseDrift` | Add `baseDrift` to the input and force a caveat ("main moved N commits") when it is above 0 |
| Cost abuse (a PR looping failures) | The 3-call cap, the org daily budget and the 25% mass-failure rule (no explanation for `mass_failure`) |

## 6. Build plan (failing test first)

1. **Pure core, `libs/runtime/suite/explain.ts` (+spec):** input builder (selects what is sent per class, enforces the caps, runs redaction, drops canary inputs) and output validator (schema, cite resolution, downgrade to `insufficient`). Tests first: a canary in the error never appears in the built prompt; a cite to a file not in the diff downgrades to insufficient; `flaky`, `infra` and `unclassified` are never sent; an injected "ignore previous instructions" stays inside the data block and `@user` is stripped.
2. **Eval harness and set** (before wiring): a recorded-case runner scoring accuracy, citation validity, abstention and confidently-wrong rate. Nothing ships until the thresholds in 4 hold on the set. Text-only first; screenshots only as a later A/B.
3. **`SuiteExplainerService` + event:** `withReservation` under task `suite_explain`, timeouts, batching, idempotent key; tests: budget refusal means no explanation and no error; model failure leaves the verdict untouched; re-push cancels.
4. **Publish phase:** extend `SuiteAnnotation`, `render-suite-check.ts` (snapshot tests, `__snapshots__`), a second `PublishSuiteCheckUseCase` phase, ordering via the check slot; test that the conclusion is identical with and without an explanation.
5. **Feedback endpoint and dashboard,** then enable behind a release-track flag (alpha orgs only, per the release-track rule), watch the not-helpful rate and the confidently-wrong rate, and verify on the product (`@kody runtime` on a connected repo) before widening.

**Unverified:** exact event/broker wiring for the new event; whether `pr-author-description.service.ts` is the right LLM-call analog; whether the existing evidence redaction handles pixels; whether the check renderer can carry a feedback link; cost per call.
