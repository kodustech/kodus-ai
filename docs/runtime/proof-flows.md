# Proof Flows and default-branch recovery

Proposal for review, GitHub first. The customer owns the executable suite. Every generated test is a conventional Cypress `*.cy.ts` or Playwright `*.spec.ts` in Git, using the project's fixtures, configuration and dependencies. Acceptance includes running it with `npx cypress run` or `npx playwright test` outside Proof. Kodus owns journey mappings, evidence and operational gate policy. Quarantine changes only the Kodus check. A separately required customer CI job still enforces its own policy.

```mermaid
flowchart TD
    PR[PR change] --> Select[Existing coverage selector] --> Suite[Run selected native specs]
    Suite --> Raw[Raw classification] --> Gate[Suite check with exceptions shown]
    Main[Baseline or verified main rerun] --> Health[Spec health and incident log]
    Health --> Gate
    Raw -->|flaky or pre_existing| Health
    Catalog[Flow catalog] --> Select
    Health --> Heal[Diagnose in isolated Proof run]
    Heal -->|product bug or uncertain| Evidence[Record diagnosis in Flow view]
    Heal -->|test bug| Validate[Prove native spec patch on pinned SHA]
    Validate --> Review[Owner reviews repair PR]
    Review -->|merged| Main
    PR --> Gap[Uncovered journey] --> Explore[Targeted exploratory Proof]
    Explore --> Promote[Review finding or journey intent]
    Promote --> Validate
```

## Phase 1 — Core Proof Flows and quarantine

A Flow names a business journey and maps to zero or more repository specs. A spec may cover multiple Flows. Catalog membership has no effect on native test discovery. Show unmapped specs and empty Flows. Roll up member quarantine counts, observed outcomes and last execution time. An unobserved spec has unknown health.

### Postgres blueprint

Append migration **74** after version 73 in `apps/runtime/src/shared/persistence/runtime-schema.ts:1490`. Proposed tables in schema `runtime`; identifiers and paths below are text unless typed otherwise.

| Table | Columns and constraints |
|---|---|
| runtime_suite_specs | organization_id, environment_id, repository_id, spec, state (active or quarantined, default active), reason nullable, version bigint default 0, green_streak int default 0, verification_sha nullable, changed_at timestamptz. PK (organization_id, environment_id, repository_id, spec). Repository qualifies the environment-relative path for multi-repo environments. |
| runtime_suite_flows | organization_id, environment_id, flow_id uuid, name, description, version bigint, updated_at timestamptz. PK (organization_id, environment_id, flow_id). |
| runtime_suite_flow_specs | organization_id, environment_id, flow_id uuid, repository_id, spec, mapped_sha. Composite PK across the first five columns and composite foreign keys to both parents. |
| runtime_suite_spec_events | organization_id, environment_id, repository_id, spec, event_key, actor, reason, from_state, to_state, suite_run_id nullable, sha nullable, evidence jsonb, created_at timestamptz. PK (organization_id, environment_id, repository_id, spec, event_key). Include streak observations in the journal for deduplication. |
| runtime_suite_runs | Add quarantine_decisions jsonb nullable, containing spec, version, reason and affected results at conclusion. Existing rows retain their original verdict. |

### State transitions and execution

1. Feed the final classification from `libs/runtime/suite/classifier.ts:168` to a proposed pure function `transitionQuarantine`. Either `flaky` or `pre_existing` moves active → quarantined and records the triggering title, signature, run and SHA. A manual toggle takes the same transition with actor and reason. Other classes retain current state. Reject stale PR-head classification before applying an automatic transition. A replay of evidence preceding a manual release cannot reopen quarantine.
2. Keep all selected specs on the shard queue. At conclusion (`apps/runtime/src/worker/suite/suite-engine.ts:1721`), read quarantine after applying this run's transitions. Extend `libs/runtime/suite/verdict.ts:45` with a pure gate projection: quarantined spec assertion failures are visible and non-blocking, including newly failing titles in that spec. Highlight those titles separately in the check. Failures in active specs and run-level infrastructure, cancellation, timeout or nothing-ran outcomes retain existing semantics. Preserve raw results and classifier evidence. Adjust the ratio stop at `apps/runtime/src/worker/suite/suite-engine.ts:1448` so quarantined assertion failures cannot cancel active work.
3. Persist the applied decisions with the terminal result at `apps/runtime/src/worker/suite/pg-suite-runs.ts:174`. Build the report from that snapshot through `apps/runtime/src/worker/suite/suite-publisher.ts:87`, `libs/runtime/suite/report.ts:134` and `libs/runtime-publish/domain/render-suite-check.ts:84`. Include count executed, suppressed failures, evidence links and effective check outcome. The existing verdict already tolerates proven pre-existing failures. Track actual changes in conclusions.
4. Feed verified current-main executions from `apps/runtime/src/worker/suite/pg-suite-main-results.ts:47` into the same transition. Quarantined → active after three consecutive independent clean runs of the full spec on one current main SHA; make the threshold explicit in the UI. Verify all expected titles executed without failed attempts before flattening results (`libs/runtime/suite/types.ts:33`). Reset on failure, retry, incomplete execution or changed verification SHA. Ignore stale heads. Serialize observations per spec, insert the unique event and update state/streak in one transaction. Deduplicate by run ID for executions or request ID for manual transitions.
5. Lazy baselines (`libs/runtime/suite/main-history.ts:82`) can leave a spec unverified. Schedule bounded targeted checks for quarantined specs on current main through the existing suite engine. Coalesce duplicate requests, enforce a per-environment host-minute budget and show pending verification when exhausted. A deleted or renamed spec requires catalog review.
6. Extend the environment suite API (`apps/api/src/controllers/runtime/runtime-environments.controller.ts:198`) with paged Flow/spec/history reads, Flow create/edit/delete, membership changes and a versioned quarantine toggle. Scope access by organization and environment and require admin rights for writes. Deleting a Flow removes only its mappings. Extend `libs/runtime/api/domain/suite-view.ts:3` and `apps/web/src/app/(app)/runtime/environments/[environmentId]/_components/e2e-suite.tsx:207` with journey membership editing, raw results, quarantine reason, recovery progress and audited toggles.

**Test first.** Cover both classifier triggers, manual toggles and repeated events. Exercise strict and default gates with mixed active/quarantined reds, all specs quarantined, infrastructure failure and zero results. Test interrupted streaks, concurrent observations, SHA changes and a replay after manual release. Verify tenant isolation and shared spec membership across two Flows. Run a native fixture suite through its normal CLI and Proof; inspect both published check and Flow detail after release.

**Pilot measures.** Track executed versus selected quarantined specs (target 100% for completed healthy-host runs), PRs unblocked, independent active-spec regressions incorrectly suppressed (target zero), quarantine age and host-minutes per recovery. Phase 1 makes no Git edits.

## Phase 2 — Repair through review

Start one heal job per quarantine event or confirmed main failure, input SHA and signature. Pin app, spec, runner and fixtures. Reproduce the original failure, inspect redacted traces and compare expected behavior against trusted requirements. Record a product regression in the Flow view with replay evidence. Ambiguous intent stays open. A test defect permits a native spec patch preserving the business assertion. Reject skips, relaxed assertions, retries added to hide failure, production edits and dependency changes. Run the original and patched test on the same application revision, then require three of three independent clean first attempts on isolated hosts. Any red, skip or infra result withholds the PR.

Publish via the product-side Git integration (`libs/platform/infrastructure/adapters/services/github/github.service.ts:1185`, branch writes at line 1337). Use an explicit bot branch and expected base/head, verify the provider commit matches the proved tree, request owner review and link original failure plus all proof runs. Never expose write tokens to the runner. Reconcile an existing branch/PR before retry; one open PR per incident, one candidate per evidence SHA, bounded daily host-minutes and no recursive heal on bot PRs. Human merge returns to Phase 1 verification. On intentional UI changes, propose a patch on the originating PR after owner confirms intent; commit only with permission against the unchanged head. Fork or stale head gets a suggestion. Measure accepted repairs, recurrence after merge, cost per accepted fix and time to green main. No automatic merge.

## Phase 3 — Journeys, gaps and native regression coverage

Use the Phase 1 catalog to group the deterministic selection from `libs/runtime/suite/select.ts:135` by impacted journey. Execute each selected path once, including unmapped paths; preserve full-run fallbacks. For an explicitly requested Flow, run its mapped specs. Flag stale mappings, renamed paths and journeys lacking mapped tests. Use the remaining per-PR compute budget for exploratory Runs scoped to changed, unmapped behavior. Record why each ran or was deferred. Keep suite check and exploratory verdict separate.

Promotion accepts a reproducible finding or an owner-approved journey description. Reuse Proof replay evidence as input (kept probes already have their own lifecycle, `docs/runtime/kept-checks.md:14`). Infer framework and fixture patterns from trusted repository files. For bugs, demonstrate red on the affected revision and green on a corrected revision before offering a mergeable regression test; pending fix stays linked. For a journey, prove the stated assertions on the target SHA. Use Phase 2 stability and PR controls. Update mappings only after merge. Track reviewed gaps closed by merged executable tests, duplicate proposals, regressions subsequently caught and incremental host-minutes.
