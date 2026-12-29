# Suite quarantine: test identity and known failure

> Verified locally with PostgreSQL. Publication on a connected repository still needs a live run.

## Release note for environment owners

Spec-wide exceptions stop applying with migration 83. Before enabling the new worker for required checks, review existing exceptions. The catalog marks them **Legacy spec quarantine**. Enroll individual tests with their exact title and current failure signature. Until then, those failures can turn a tests-mode check red. Playwright signatures use the `[pw:relative:…]` format. The fingerprint includes the line offset from the test declaration. Moving the entire test preserves it. Inserting lines inside the test can change it. Preview signatures without this version are marked in Manage tests and require re-enrollment because their hashes cannot recover that offset.

## Rollout

Deploy the Runtime workers first. Wait for migrations 83 and 84 to finish, apply the updated reader grants and drain older workers before deploying the API and web app. Older workers cannot consume test policy commands. During the rollout, published checks keep the previous message format. Failure signatures stay in the worker's stored decisions.

## Playwright reporting

Set `PLAYWRIGHT_JUNIT_INCLUDE_RETRIES=1` on supported Playwright versions to report recovered attempts. Proof can only verify retries the reporter includes. Combined failures, ambiguous matcher messages and JUnit execution errors remain visible and cannot be suppressed.

## Criteria and decisions

- Identity is `(organization_id, environment_id, repository_id, spec, title)`. The title is the runner's full test title. A missing title cannot be quarantined. `spec` is retained for catalog and flow grouping, but its legacy quarantine state grants no exception.
- A quarantined test carries exactly one normalized error signature. The exception applies only to a completed failed assertion with the same title and signature. Infra, timeout, not-run, missing results and missing signatures follow the existing gate. A second failure in the same spec is judged separately. Duplicate titles, conflicting attempts and a hook that prevents a test from running cannot inherit an exception. Results and classification remain stored and visible.
- `pre_existing` is a diagnosis, not an entry policy. Automatic entry accepts `flaky` with a trustworthy first-pass signature and a current PR head. The default entry threshold is one distinct PR head. Replaying a head never increases its count, including after an intervening head. A changed signature starts a new count. Shadow runs, specs reached by the PR and runs without changed-file or reach data cannot enroll automatically. Missing or stale coverage maps also stop automatic entry. Partial reach still informs diagnosis. A flaky classification inferred solely from spec history cannot enroll a test. Migration 84 discards pending single-head counts for entry purposes. Only observations at the current head count; delivery is idempotent by event key. No classification from the current run changes its own CI tests-mode snapshot.
- Environment policy: automatic entry (default on), distinct commits with a flaky failure before entry (default 1, range 1–20), clean main observations before release (default 3, range 1–20). The main observations must be on one current SHA and the test must pass on its first attempt. A different failed test in the same completed spec does not reset its streak. Per-test policy: `automatic`, `always` for the known signature (no automatic release), `never` (releases and prevents automatic entry). Manual quarantine requires title, signature, reason and version. Manually releasing an always-quarantined test or quarantining a test set to never returns its policy to automatic. The same event records the old and new policies. Management requires RuntimeEnvironment Manage; reads require Read. Mutations use the outbox, optimistic versions and audit events.
- Existing spec-level quarantine rows and API commands remain readable and writable for compatibility, but are not promoted to per-test exceptions. They have no trustworthy test identity/signature. Operators must explicitly enroll a test. This keeps old data fail-closed through migration 83.
- `ci_result: tests` still closes on a raw new failure as soon as a complete first pass exists. Final verdict and published report use the same quarantine snapshot. Confirmed regressions always block, including when their signature matches a quarantine. Other failures appear separately from suppressed failures; origin classes and raw failed totals remain visible. The default and strict gates retain their treatment of unproven failures.
