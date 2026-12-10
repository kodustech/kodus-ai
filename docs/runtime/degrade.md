# Degrade: failures the Runtime survives on purpose, made visible

Observability only. `degrade` changes no verdict, no state and no control flow: the code that used to swallow a failure still goes on without the lost best-effort work; it now says so.

## What exists

- `apps/runtime/src/shared/observability/degrade.ts`
  - `degrade(feature, error, scope?)`: sync, never throws, returns nothing. Counts `runtime.degraded{feature}` and writes one log line `{msg:'runtime.degraded', feature, reason, runId?, claimId?}`. `reason` is the error class plus the scrubbed message, at most 200 characters (a token-shaped string is redacted). If the log or the metric sink itself throws, that is swallowed and counted once on `runtime.degraded.sink_failed` (no recursion).
  - `settled(p, feature, scope?, fallback?)`: for a main-path await. Counts every rejection and returns the fallback, but **rethrows a cancellation** (DBOS) unchanged.
  - `settledCleanup(p, feature, scope?, fallback?)`: for `finally` and cleanup paths. Counts and swallows everything, cancellation included, so the cleanup that follows (claim release, host lease) still runs.
  - `observed(p)`: a view of a promise that never rejects, for a promise created now whose failure **another consumer handles**. The one allowlisted pattern; `observed-sites.spec.ts` lists every call with its creation site and its handler.
  - `configureDegrade({ log, metrics })` is called where the worker and the hub build `RuntimeMetrics`; both `main.ts` call `assertDegradeConfigured()` so production refuses to start without it. Unconfigured, `degrade` is a silent no-op for unit tests only.
- `DEGRADE_FEATURES` (`libs/runtime/contracts/enums.ts`): the closed `feature` label. A value outside it is a TypeScript error, and the catalog meter records `other` if one is forced.
- Taxonomy: counters `runtime.degraded` (label `feature`) and `runtime.degraded.sink_failed` in `libs/runtime/telemetry/taxonomy.json`, byte-identical in `apps/runtime-cell/internal/telemetry/taxonomy.json`.

## Lint ratchet: `kodusRuntime/no-silent-catch`

`scripts/runtime/eslint-no-silent-catch.js`, scoped to `apps/runtime`, `libs/runtime` and `libs/runtime-publish` (specs, `testing.ts` and `e2e`/`testing` directories are ignored). It bans:

- **R1** an empty `catch` block (a comment does not excuse it);
- **R2** `.catch(() => undefined | null | void 0 | {})` with an empty body, async or not.

Sites that existed when the rule landed are in `scripts/runtime/silent-catch-baseline.json`, passed to the rule as an option (editing the file invalidates `eslint --cache`). An entry is matched by fingerprint, `file | enclosing function | kind | caught expression | #occurrence`, so moving a site to another line does not matter; renaming the file, the function or the caught expression does (regenerate with `--write`). Each entry has a `reason` and a `status` of `baseline` (to be converted) or `justified` (the reason names the creation site).

`node scripts/runtime/silent-catch-baseline.mjs`:

| flag | does |
| --- | --- |
| `--init` | creates the baseline from the tree (only when none exists) |
| `--write` | drops entries whose site is gone, re-keys a renamed site. **Refuses to add an entry**; a new site is fixed, or added by hand with a reason |
| `--check` | fails on a stale entry, an unlisted site, an entry without a reason, a justified entry that does not name its creation site |
| `--check-watch` | fails when the watch count is above `silent-catch-watch.json` |
| `--ratchet` | fails when the baseline or the watch count grew against `origin/main` (`--base-ref`, or `--base-file`/`--base-watch-file`) |

CI (`runtime-validation.yml`) runs `--check --check-watch --ratchet` and the lint. The fetch of `origin/main` is not allowed to fail, and `--ratchet` fails when the base ref cannot be resolved. It passes as a first landing only when the ref resolves and holds no baseline file; once main carries the baseline that case cannot recur.

### What this does not cover

Rule R2 only sees an inline arrow or function with a no-op body. It misses `.catch(noop)`, `.then(undefined, () => {})` and `.catch(() => { void 0; })`. A legitimate rename of a baselined site is re-keyed by `--write`, but `--ratchet` then reports the re-keyed entry as "added since the base"; land the rename with the base updated, or convert the site.

A catch whose only statement is `return` or `continue` (the *watch list*: 85 and 5 today) is **not** reported. It is only counted, and CI fails if the count grows. Return-only catches in `image-store.service.ts` and `claim.service.ts` were converted by hand. Treat the lint as a ratchet against new silent catches of the two banned shapes, not as proof that nothing is swallowed.

## Control-flow note

`settled()` rethrows a cancellation where the old `.catch(() => undefined)` swallowed it, on main-path awaits (hard expiry, progress polling, phase estimates, cell preference). That is deliberate: a cancelled workflow must stop. Background and cleanup awaits (claim release, image-store renew loop) use `settledCleanup`, which keeps swallowing everything.

Degrades that happen before `configureDegrade` runs are tallied and replayed once it does; the worker asserts the wiring before `app.init()`.

## Converted in this change

`run-orchestrator.ts`, `claim.service.ts`, `image-store.service.ts`, `suite-engine.ts`, `hub-environment-runtime.ts`. The remaining baselined sites are converted file by file later; each conversion removes entries and never adds one.

## Alert definition (to apply in the infra repo)

Not wired yet: until this lands the counter is write-only, so nothing here can claim the failures are *observable* in production. Tracked as a follow-up PR in the infra repo.

```yaml
groups:
  - name: kody-runtime-degraded
    rules:
      - alert: RuntimeDegradedRate
        expr: sum by (feature) (increase(runtime_degraded_total[15m])) > 0
        for: 30m
        labels: { severity: warning, component: kody-runtime }
        annotations:
          summary: "Runtime degraded {{ $labels.feature }} for 30 minutes"
          description: A best-effort feature keeps failing. The runtime.degraded log line has the error class and the run or claim id.
      - alert: RuntimeImageStoreGrantFailing
        expr: sum(increase(runtime_degraded_total{feature="image_store_grant"}[10m])) > 0
        labels: { severity: page, component: kody-runtime }
        annotations:
          summary: The image store refused a credential
          description: Any image_store_grant degrade on a fresh environment means builds run without the cache (build cache 0/N). Page on the first one.
      - alert: RuntimeDegradeSinkFailing
        expr: increase(runtime_degraded_sink_failed_total[15m]) > 0
        labels: { severity: warning, component: kody-runtime }
        annotations:
          summary: degrade() could not write its own log or metric
```

Rate by feature is `sum by (feature) (rate(runtime_degraded_total[5m]))`.
