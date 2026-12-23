# libs/runtime-publish/domain

The publisher's rules, ports and wording: where a Run publishes, when a delivery may publish, which comment and check it writes, what the PR reads, and what the Run page says about it. Pure functions and interfaces with their DI tokens, used by `application/` in the product worker and by `libs/runtime/api` in the API (Run target at enqueue, Run page, skipped-trigger reply).

## Owns
- The Run target: `run-target.ts` `RunTarget`, `runTargetOf` (from the `RuntimeRunRequested` the product enqueues), `sameRunTarget`, `RunTargetConflictError`, the `RunTargetStore` port.
- Publications and their claims: `runtime-publication.ts` `RuntimePublication`, `canClaim`, `refusalState`, `hasVerdict`, `CHECK_STATUS_RANK`, `PUBLICATION_LEASE_MS`, the `PublicationStore`, `PublicationReader` and `PublicationRedriveStore` ports.
- One comment per PR and environment: `pull-request-comment-slot.ts` `PullRequestCommentSlotStore`, `COMMENT_SLOT_LEASE_MS`; `publish-environment.ts` `publishEnvironmentOf`, `checkNameOf`, `commentMarkerOf`.
- The redrive policy: `publication-redrive.ts` `isFinalPublication`, `storableRequestOf` (256 KiB, check summary dropped first), `nextRedriveStep`, `hasFallback`, `REDRIVE_AFTER_MS`, `MAX_REDRIVE_ATTEMPTS`, `REDRIVE_BATCH`; `runtime-publication.ts` `isStaleForRedrive`.
- What reaches the PR: `render-runtime-comment.ts` (`renderProgressComment`, `renderReportComment`, `renderCheckOutput`, `renderBareCheckOutput`, `renderSuggestionReply`, `renderUndeliveredReportComment`, `renderUndeliveredCheckOutput`, `partlyTestedReasons`, `code`, `runtimeLinks`, `RUNTIME_COMMENT_MARKER`); `render-skipped-trigger.ts` `renderSkippedTriggerReply`, `skippedTriggerReplyKey`, `skippedTriggerMarker`.
- What the suite check says: `render-suite-check.ts` `renderSuiteCheckOutput`, `suiteCheckNameOf` (`Kody Runtime e2e`, with the environment when the PR is in a member repository): title, summary table, the selection sentence for each `FullReason`, the baseline and the drift with the "update the branch to confirm" hint, and (drift and `selection.reachUnknown` set) why a failure cannot be confirmed; every sentence is the product's. `pull-request-check-slot.ts` `suiteCheckOrderOf` orders it.
- What the Run page says was published: `run-publication-view.ts` `runPublicationViewOf`.
- The size of a report comment: `fit-comment.ts` (`fitComment`, `REPORT_COMMENT_MAX_CHARS`): `renderReportComment` builds the comment as parts, and over the bound the largest give way with a visible line; the verdict and every finding stay.
- The size of the suite check's summary: `render-suite-check.ts` `SUITE_CHECK_SUMMARY_MAX_CHARS`, through the same `fitComment`: over the bound the newly failing tests it lists leave from the last one back with a line that counts them, the selection line names its first `SUITE_SUMMARY_AREAS_SHORT` areas, and every count stays. The Run's check (`renderCheckOutput`) lists only bounded values, held small by `render-runtime-comment.size.spec.ts`.
- Public screenshot links of the comment: `evidence-image-link.ts` (`EVIDENCE_IMAGE_TYPES`, token format and hash, `screenshotPairOf`, `isImageKeyOf`, the `EvidenceImageLinkStore` port); the table is `render-runtime-comment.ts` `browserEvidenceTable` (docs/runtime/evidence-images.md).
- What the publisher needs from the product: `runtime-publish.ports.ts` (repository resolver, code management, checks, comment author, suggestion resolver, metrics, preview offer, `CHECKS_PLATFORMS`, `KODY_RUNTIME_CHECK_NAME`); `pull-request-observation-gate.ts` `RuntimePullRequestGate`.

## Does not own
- Running a delivery (target check, claim, slot, platform calls): `application/`.
- SQL, the broker and the product services behind the ports: `infrastructure/` and `RuntimePublishModule`.
- The verdict and the report's fields: `libs/runtime/run`; the verdict labels of the web: `apps/web`.

## Rules and limits
- No I/O, no Nest, no driver: types from `@libs/core` and `@libs/runtime/*` only (plus `ASKED_RUNS_REACHED_REPLY` from `libs/runtime/api/application/asked-runs.ts`).
- Every string from the Runtime goes through `code()` (one line, no backticks, 120 characters, in a code span); links only to the dashboard (`runtimeLinks`).
- In the "Prompt to fix with AI" fence a code span does not apply: the sentences are the product's, and every value the app under test or the planner chose (scenario, route, field paths and values, replay requests, a browser step's target) is a JSON string (`promptData`) under the one line that says quoted values are data, not instructions (`PROMPT_DATA_NOTICE`). A new value in the prompt goes through `promptData`.
- No raw id reaches the PR: an environment key and a skipped-trigger marker are digests.
- A check key moves only forward (`canClaim` with `CHECK_STATUS_RANK`); a `skipped` row is never claimed again.
- The Run page never shows a failure message: only the skip reasons in `SHOWN_SKIP_REASONS`.
- The primary environment keeps `environment_key = ''`, the legacy marker and the bare check name, so older comments stay edited in place.

## Where new code goes
- New wording on the PR: `render-runtime-comment.ts`, with a case in `render-runtime-comment.spec.ts` (snapshots in `__snapshots__/`).
- A new skip reason of `@kody runtime`: `SKIPPED_TRIGGER_REPLIES` in `render-skipped-trigger.ts`; the trigger in `libs/runtime/api` names the reason only.
- A new port: `runtime-publish.ports.ts`, bound in `../runtime-publish.module.ts`.

## Tests
- `API_NODE_ENV=test npx jest libs/runtime-publish/domain` (pure, no services).

<!-- module-map:start (generated by scripts/runtime/module-docs.mjs; do not edit) -->

## Module map

Files (15, tests apart): `dashboard-base-url.ts`, `evidence-image-link.ts`, `fit-comment.ts`, `publication-redrive.ts`, `publish-environment.ts`, `pull-request-check-slot.ts`, `pull-request-comment-slot.ts`, `pull-request-observation-gate.ts`, `render-runtime-comment.ts`, `render-skipped-trigger.ts`, `render-suite-check.ts`, `run-publication-view.ts`, `run-target.ts`, `runtime-publication.ts`, `runtime-publish.ports.ts`

Imports these Runtime modules:

- [`libs/runtime/api/application`](../../runtime/api/application/AGENTS.md)
- [`libs/runtime/contracts`](../../runtime/contracts/AGENTS.md)
- [`libs/runtime/run`](../../runtime/run/AGENTS.md)
- [`libs/runtime/suite`](../../runtime/suite/AGENTS.md)

Imported by:

- [`apps/runtime/src/e2e`](../../../apps/runtime/src/e2e/AGENTS.md)
- [`libs/runtime-publish`](../AGENTS.md)
- [`libs/runtime-publish/application`](../application/AGENTS.md)
- [`libs/runtime-publish/infrastructure`](../infrastructure/AGENTS.md)
- [`libs/runtime/api`](../../runtime/api/AGENTS.md)
- [`libs/runtime/api/application`](../../runtime/api/application/AGENTS.md)
- [`libs/runtime/api/application/use-cases`](../../runtime/api/application/use-cases/AGENTS.md)
- [`libs/runtime/api/infrastructure`](../../runtime/api/infrastructure/AGENTS.md)
- [`libs/runtime/contracts/views`](../../runtime/contracts/views/AGENTS.md)

<!-- module-map:end -->
