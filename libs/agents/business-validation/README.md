# Business Logic ("Delivered as asked")

Checks whether a pull request delivers what the task it names asks for, requirement by requirement, and says what is missing, half done, or not in the task. It runs inside the code review, on demand (`@kody -v business-logic`), from the CLI, and from "Test on a pull request" in the settings.

## How a check flows

```mermaid
flowchart LR
    A[BusinessLogicValidationStage<br/>starts the check] -->|beside the review| B[BusinessValidationService]
    B --> C[task-references<br/>ids in title, branch, body]
    C --> D[task-resolver + trackers<br/>read the task]
    D --> E[IntentJudge<br/>one verdict per requirement]
    E --> F[gap-check<br/>looks in the repo for open gaps]
    F --> G[BusinessLogicPublisher<br/>PR comment, check, run record]
    A -. review goes on .-> H[sandbox, analyzers, agents]
    H --> I[AwaitBusinessLogicValidationStage<br/>collects the outcome]
    G --> I
```

- **Stages** (`libs/code-review/pipeline/stages/business-logic-validation.stage.ts`): the first stage starts the check and returns; the review keeps going. `AwaitBusinessLogicValidationStage`, before the PR-level comments, collects the outcome. The check publishes its own comment and check, so a review that stops early loses nothing. Started checks wait in `PendingBusinessLogicValidations`, in memory: a review runs in one worker process.
- **Service** (`business-validation.service.ts`): finds the task (`task-references.ts`, `task-resolver.ts`, `trackers/`), grades it (`task-quality.ts`), fits the diff to the model's window, asks the judge, then re-checks open gaps across the repository (`judge/gap-check.ts`). It never writes to the PR.
- **Judge** (`judge/intent-judge.ts`, skill `libs/agents/skills/business-rules-validation/SKILL.md`): runs on the team's Business Rules model (`LLM_TASK.businessValidation`). It may take 300 s (`analyzer-timeout-ms` in `SKILL.md`); the whole check, that plus 5 min for the gap checks.
- **Publisher** (`libs/platform/application/services/business-logic-publisher.service.ts`): carries acceptances over from the last check (`carry-over.ts`), writes or edits the one PR comment (`render.ts`), the check (`check-policy.ts`), and records a run. Replies to the comment (accept, dispute) go through `business-logic-replies.service.ts`.

## Outcomes

`validated` (passed or not), `task_too_thin`, `task_missing`, `task_required`, or `skipped` with a reason (`no_reference`, `task_not_found`, `tracker_unavailable`, `judge_failed`, `judge_timeout`, `too_large_for_model`, …: `SkipReason` in `business-validation.types.ts`). Skips are silent on the PR; the run records why.

**Adding a skip reason:** map it in `runs/run-classification.ts` (`NOT_CHECKED`), or the Cockpit and the PR page won't say why the PR wasn't checked.

## Runs: what every view reads

Every check is a document in `businessValidationRuns` (`runs/validation-run.model.ts`), kept a year. Nothing reads the PR comment back.

| View | Reads | Code |
|---|---|---|
| Settings card (is it working) | last 30 days | `runs/insights.ts` `summarizeStatus` |
| Cockpit "Delivered as asked" | standing run per PR in the range | `runs/insights.ts` `summarizeIntent` |
| The PRs behind a Cockpit number | same runs, one rule per number | `runs/intent-pull-requests.ts` |
| PR page block | the PR's standing run, and a skipped re-check after it | `runs/pull-request-view.ts` |

The **standing run** (`standingRank` in `runs/run-classification.ts`) is what Kody's comment on the PR shows: a verdict on the PR over a CLI verdict over a skip, newest within each. A skipped re-check never replaces a verdict; the settings health card still reads the newest run.

`runs/run-classification.ts` is the one reading of a run they share: the PR key, who wrote it (commit trailers, the agent's line in the PR description, its branch prefix), why it wasn't checked (no task, task not read, too thin, couldn't judge), and what became of a flagged gap (fixed, open, waived). Change a definition there, not in a view.

Routes: `apps/api/src/controllers/businessLogic.controller.ts` (`/business-logic/*`). Screens: settings `apps/web/src/app/(app)/settings/code-review/[repositoryId]/business-logic`, Cockpit `apps/web/src/features/ee/cockpit/_components/intent-tab.tsx`, PR page `.../pull-requests/[repositoryId]/[prNumber]/_components/business-logic-card.tsx`.

## Settings

`settings.ts`: where the task lives and where its criteria are, whether a task is required, when to re-check (`recheckOn`: on request, while the last check failed, every push), whether to comment when everything is met, and the team's guidance to the judge.

## Evals

- `evals/business-logic`: the production stage on PRs that close a ticket; floor in `targets.json`. Run: `node evals/business-logic/run.js --gate`.
- `evals/business-logic-requirements`: requirement-level verdicts.
- `test/evals/business-rules-validation/task-resolution`: which task a PR names, per tracker, no model.

Both evals drive the stage the way the pipeline does: start it, then settle it with `AwaitBusinessLogicValidationStage`.
