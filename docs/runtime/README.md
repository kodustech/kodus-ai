# Kody Runtime docs

Index of `docs/runtime/`. Every doc starts with a `> Status (checked against code 2026-11-28)` line. Trust that line before the prose:

- `implemented`: the code matches the doc.
- `partial`: some sections are built; the line names which are not.
- `proposal`: not built. Do not assume the behavior is live.
- `obsolete`: superseded or contradicted by code; the line names by what.

When a doc and the code disagree, the code wins. Each module's `AGENTS.md` is the per-module truth ([module-docs.md](module-docs.md)).

## Start here

1. [architecture.md](architecture.md): processes, stores, retention, where new code goes.
2. `run-path.md`: one Run, end to end, with the proof of each step and its live status; its section 4 maps every failure to where to look.
3. `knobs.md`: every flag, env var, pool field and hard-coded limit, with its default; start from "Defaults that bite".

To see where one Run stopped, on the dev stack VM: `ssh <vm> 'bash -s' -- <run-id-prefix|latest> [--logs] < scripts/runtime/run-trace.sh`.
4. [dev-agent37.md](dev-agent37.md): run the dev stack on a VM with agent37 hosts.
5. [glossary.md](glossary.md): the terms.

## All docs

### Core flow

| File | Purpose | Status | Read when |
| --- | --- | --- | --- |
| [architecture.md](architecture.md) | System map, stores, data lifecycle, patterns | implemented | first, before any change |
| [glossary.md](glossary.md) | Product and system vocabulary | implemented | a term is unclear |
| [environment-setup.md](environment-setup.md) | How an environment comes up: recipe, boot, bake, repair | implemented | touching setup, recipe author, blockers |
| [multi-repo.md](multi-repo.md) | Environments of several repositories | implemented | touching membership, tokens, `ws/<alias>` |
| [intent-oracle.md](intent-oracle.md) | Assertions from the PR text decide described changes | implemented | touching the gate or the intent author |
| [calibration.md](calibration.md) | PRs with known outcomes, run through the product, judge the Runtime | in use (dev) | after changing the planner, the gate or the publisher |
| [planner-eval.md](planner-eval.md) | Eval of the test planner and recipe author | implemented | changing planner or author quality |
| [webhook-reconciler.md](webhook-reconciler.md) | Hands lost-webhook PRs to the trigger | implemented | a PR never became a Run |
| [exercised-lines.md](exercised-lines.md) | Proving the change ran, via coverage | partial | touching coverage or the verdict threshold |
| [kept-checks.md](kept-checks.md) | A proven regression stays guarded | partial | touching kept checks (no screen yet) |
| [monorepo-speed-and-targeting.md](monorepo-speed-and-targeting.md) | Faster PR side, per-app envs, leaf diff | partial | only section 3 (leaf diff) is live |

### Build & images

| File | Purpose | Status | Read when |
| --- | --- | --- | --- |
| [build-cache.md](build-cache.md) | Build state eviction ledger and OCI remote cache | implemented | cold builds, evicted state |
| [shared-baked-environments.md](shared-baked-environments.md) | Share bakes between cells through a registry | partial | self-hosted with several cells |
| [shared-image-store.md](shared-image-store.md) | Build once, share PR images and cache by grants | partial | PR-side build cost, image store |
| [incremental-pr-side.md](incremental-pr-side.md) | Apply the diff over main's prepared state | proposal (on hold) | never assume it exists |

### Isolation & cells

| File | Purpose | Status | Read when |
| --- | --- | --- | --- |
| [isolation-architecture.md](isolation-architecture.md) | Machines, backends (gVisor, Firecracker), phases P0-P5 | partial | choosing or changing a backend |
| [isolation-p3-snapshots.md](isolation-p3-snapshots.md) | Firecracker snapshots and the signed cell update | partial | microVM snapshots, `cell update` |
| [sandbox.md](sandbox.md) | Code sandbox on the cell, OpenBao secrets | partial | sandbox provider, placeholder secrets |
| [gvisor-warm-fork-reset.md](gvisor-warm-fork-reset.md) | Warm spare swapped in at reset | implemented (flag, off) | slow resets on docker-gvisor |
| [gvisor-checkpoint-reset.md](gvisor-checkpoint-reset.md) | gVisor checkpoint/restore research | obsolete | only for the Docker 28/29 findings |
| [fork-from-checkpoint.md](fork-from-checkpoint.md) | Fork a checkpoint; cache-aware placement | partial | boot time of two sides, placement |
| [egress-allowlist.md](egress-allowlist.md) | Egress tiers, mirror, approvals | partial | any egress or injector change |
| [self-hosted.md](self-hosted.md) | Cell registration and trust roots; operating OpenBao (runbook, what is still open) | implemented | enrolling or hardening a cell host; running the secret store |
| [cell-distribution.md](cell-distribution.md) | How a cell release reaches a cell | partial | cutting a cell release |
| [host-providers.md](host-providers.md) | Where Runs execute: pools, agent37, fleet | partial | fleet, pools, host lifecycle |
| [preview-urls.md](preview-urls.md) | Open a Run's system in a browser | partial | preview edge, tunnel, settings |
| [evidence-images.md](evidence-images.md) | Screenshots in the PR comment: public image links | implemented (not proven on a Run) | the comment's images, `GET /runtime/public/evidence/:token` |
| [persistent-state.md](persistent-state.md) | Tool layer (built), data-only reset (built), hibernating preview (not) | partial | tool layers, reset modes |

### Operations

| File | Purpose | Status | Read when |
| --- | --- | --- | --- |
| [observability.md](observability.md) | Metric taxonomy, traces, hang detector, Health | implemented | adding a metric or log event |
| [alerts.md](alerts.md) | Alert rules and runbook | implemented | an alert fired |
| [usage-report.md](usage-report.md) | Monthly usage per org | implemented | pricing, usage questions |
| [cost-metering.md](cost-metering.md) | Exact cost ledger and price book | partial (only Phase 1) | touching cost numbers |
| [dev-agent37.md](dev-agent37.md) | Dev stack on a VM with agent37 hosts | implemented | testing the Runtime on agent37 |
| [licensing.md](licensing.md) | Who may use the Runtime: release AND license, EE pieces, outage rule | implemented | gating, granting or debugging access |
| [pilot-runbook.md](pilot-runbook.md) | Enable an org, stop switches, limits, investigation, known limits, the production release (section 11) | implemented | running a closed customer pilot; shipping a release to production |
| [module-docs.md](module-docs.md) | The per-module `AGENTS.md` convention | implemented | adding a module |

### CI & e2e

| File | Purpose | Status | Read when |
| --- | --- | --- | --- |
| [e2e-suites.md](e2e-suites.md) | Run a repository's own e2e suite: shards, baseline, classifier | implemented | suites, selection, re-runs |
| [explain-the-red.md](explain-the-red.md) | One cited line on why a PR-caused suite failure fails, or an abstention | design, not built | suites, LLM |
| [ci-jobs.md](ci-jobs.md) | Any CI job a repository needs | proposal | never assume it exists |

### Product & reports

Covered above: [evidence-images.md](evidence-images.md), [usage-report.md](usage-report.md), [kept-checks.md](kept-checks.md), [intent-oracle.md](intent-oracle.md), [calibration.md](calibration.md), [preview-urls.md](preview-urls.md), [exercised-lines.md](exercised-lines.md).

### Proposals (nothing or little built)

| File | What is not built |
| --- | --- |
| [ci-jobs.md](ci-jobs.md) | everything: no `.kodus/ci.yaml`, job model or importer |
| [incremental-pr-side.md](incremental-pr-side.md) | everything; on hold |
| [cost-metering.md](cost-metering.md) | ledger, price book, allocation, reconciliation (P2-P6) |
| [monorepo-speed-and-targeting.md](monorepo-speed-and-targeting.md) | sections 1 and 2 (faster PR side, per-app environments, prebuild) |
| [persistent-state.md](persistent-state.md) | feature A, the hibernating preview |
| [fork-from-checkpoint.md](fork-from-checkpoint.md) | cell holdings, cache-aware placement, boot-path telemetry, round ceiling |
| [host-providers.md](host-providers.md) | `pooled` loop, AWS and bare-metal adapters, fleet screens |
| [isolation-architecture.md](isolation-architecture.md) | P4 Kubernetes, P5 cloud fleet |
| [preview-urls.md](preview-urls.md) | phases 3-4 (installer, Helm, share links, kill switches) |

## Contradictions found

Doc position against the code (checked 2026-11-28). Line numbers are of the docs after the status line was added.

1. `e2e-suites.md` (old header, "design, no code") vs `apps/runtime/src/worker/suite/suite-engine.ts`, `libs/runtime/suite/*`, `apps/api/src/controllers/runtime/runtime-runs.controller.ts:93-113`: the engine, queue, baseline, selection and routes are built. Header replaced.
2. `monorepo-speed-and-targeting.md` (old header, "design, no code") vs `libs/runtime/run/leaf-changes.ts`: section 3 is built. Header replaced.
3. `monorepo-speed-and-targeting.md:573` names `gate/leaf-changes.ts`; the file is `libs/runtime/run/leaf-changes.ts`.
4. `cost-metering.md:6` ("Nothing here is built yet") vs `cost-metering.md:79` (Phase 1: M4, M8 fixed) and `libs/runtime/api/domain/run-cost.ts:32` (`AWS_EC2_LIST_PRICES`).
5. `persistent-state.md:10` (old header: feature B not built) vs `apps/runtime-cell/internal/drivers/dockergvisor/toollayers.go`, `apps/runtime-cell/cmd/cell/config.go:433` (`-gvisor-toollayer`), `apps/runtime/src/hub/cell-hub.ts:46` (`toollayer.built`). B is built behind a flag.
6. `fork-from-checkpoint.md:67` ("Re-making the template when the default branch moves: Not found") vs `fork-from-checkpoint.md:334` ("Built") and `libs/runtime/api/application/default-branch-push-setup.service.ts`. The table row is stale.
7. `fork-from-checkpoint.md:65` cites `cmd/cell/config.go:255-258` and `:63` cites `microvm.go:508-514`; the code is at `config.go:260-263` and `microvm.go:518`. Line references drift in several docs (also `e2e-suites.md:736` cites `template-rebuild.ts:11-13`, now `apps/runtime/src/fleet/template/template-rebuild.ts:18`).
8. `cell-distribution.md:185` ("no script or doc installs runsc ... or the cell units") vs `self-hosted.md` (about lines 278-362: the installer's `cell-host.sh install/upgrade`, kept in another repository) and `scripts/selfhosted/provision.sh`. Written a day apart; the installer scripts are not in this tree.
9. `ci-jobs.md` and `fork-from-checkpoint.md:47` cite `docs/runtime/plan-status.md` (the Decided table); the file is not in this tree. Both say so; the decided items cannot be checked here.
10. `alerts.md:322` cites `shared/runtime-schema.ts`; the file is `apps/runtime/src/shared/persistence/runtime-schema.ts`.
11. `build-cache.md:158` and `:184` both number a section `## 5.`.
12. `intent-oracle.md` ("The setting: ... not built yet") is consistent with the code: only `libs/runtime/run/run-messages.ts:320` (`intentChecks`) exists, no org setting. Treat the doc's "on by default with an org setting to turn it off" (decision 9) as half built.
