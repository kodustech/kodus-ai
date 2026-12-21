---
name: deep-scan
description: Orientation for any work on Deep Scan / Kodus Security (libs/security-scan, the deep-scan screens in apps/web, the security-scan API routes, the cloud connections, evals/security-scan). Use it before changing Deep Scan code or copy, before running its tests or evals, and when someone asks why a scan reported, missed, refuted or cut something, or "where do I change X" in Deep Scan. It says what the product must deliver, the rules that cannot bend, where each part lives, and how to prove a change.
---

# Deep Scan: what it must deliver and how to change it safely

## What the product must deliver

A scan reads a repository (and, if the customer opted in, their cloud accounts, read only) and tells a
developer **what is wrong, how sure Kodus is, and the one next step**. The reader is usually not a
security specialist. Every screen and every finding answers, in plain words:

1. What can happen, in terms of their product and data, not in CWE names.
2. How sure Kodus is: proven, holds under one stated assumption, or not yet known (and what would settle it).
3. What to do now: one step they can take, and a check before anything that cannot be undone.

Jargon (CWE, IAM, SSRF, reachability) may appear as a detail, never as the only explanation.
A wrong "all clear" is worse than "not read": never show clean, pass, none or 0 for something that
was not read, was read in part, or was cut by a limit. Say what was not read.

## Rules that cannot bend

- **Do not change the code review.** No edits to `libs/code-review`, `libs/agents`, `libs/llm`,
  `libs/common` from Deep Scan work without an explicit ask. Deep Scan does not re-implement what the
  code review already does.
- **Customer code is data.** Never execute, clone outside the scan sandbox, or load skills or
  instructions from the scanned repository or the web at runtime.
- **Cloud is read only and opt-in.** Never create resources, never spend the customer's cloud money,
  never ask for write permissions. A module the customer did not grant reads "not read", never "clean".
- **No secret values anywhere:** not in findings, logs, tests, fixtures, evals or commit messages.
- **Destructive advice needs proof.** Delete, rotate, revoke, rewrite history, drop a permission: only
  for a proven finding; otherwise give the check-first step. Reuse `domain/advice-guard.ts`.
- **A model's refusal is not a control.** Anything that must always happen (budget, scope, read-only,
  credential-file blocking) is code, not a prompt instruction.
- **A security fix carries a test that fails on the old code**, and the commit says nothing about the hole.
- A new route whose body carries user-written text needs a WAF entry in kodus-infra (see AGENTS.md).

## The map

- Engine and lenses: `application/security-scan-engine.ts`, prompts in `domain/scan-prompts.ts`,
  work units and planning in `domain/scan-units.ts`, `domain/plan-forecast.ts`.
- Refute and prove: `application/scan-verifier.ts`, `domain/refuted-findings.ts`,
  `application/scan-fix-review.ts`, `domain/fix-readers.ts`, `domain/fix-verify.ts`.
- Spend: `domain/budget-meter.ts` (enforced in code; the model never reports its own spend).
- What was read and what was cut: `domain/coverage-ledger.ts`, `domain/coverage-gaps.ts`,
  `domain/read-gaps.ts`, `domain/data-manifest.ts`.
- Identity of a finding across scans: `domain/finding-fingerprint.ts` (class, file, symbol, CWE; no line
  numbers, so moved code keeps its identity).
- Dependencies and reachability: `application/package-reach.ts`, `application/advisory-monitor.ts`.
- Deterministic checks (Terraform, containers, agent files, CI): `domain/terraform-surface.ts`,
  `domain/container-surface.ts`, `domain/agent-surface.ts`, `domain/repository-checks.ts`,
  `application/instruction-review.ts`.
- Cloud: `application/cloud-*.ts`, `domain/cloud-*.ts`; sign-in via OIDC in `domain/cloud-sign-in.ts`.
- Report and gate: `domain/application-report.ts`, `domain/release-gate.ts`, `domain/fix-queue.ts`,
  `application/report-since.ts`.
- Job: `application/security-scan-job.processor.ts`. API: `apps/api/src/controllers/securityScans.controller.ts`.
- Web: `apps/web/src/app/(app)/deep-scan/_components/`; services in `apps/web/src/lib/services/security-scans/`.
- Context the scan builds about the app: `libs/security-scan/APPLICATION_CONTEXT.md`.
- User docs: `docs/en/how_to_use/security/`.

## Proving a change

Free, run on every change:

```bash
pnpm run test --maxWorkers=2 libs/security-scan "apps/web/src/app/\(app\)/deep-scan" apps/web/src/lib/services/security-scans apps/api/src/controllers
node --test evals/security-scan/*.test.js
npx tsc -p tsconfig.json --noEmit
(cd apps/web && npx tsc --noEmit -p tsconfig.json)
```

`npx jest` alone fails: tests need `pnpm run test` (it sets NODE_OPTIONS). `node --test` needs the
glob, not the directory.

- **Scoreboard** (free, no model, no network): `node evals/security-scan/scoreboard.js <export.json>`
  counts harmful or unproven advice, false greens, and how many of six daily questions a scan answers.
  Run it on an exported scan before and after a change to the copy or the report. `--gate` fails on any
  harmful advice or false green.
- **Paid evals** (`evals/security-scan/README.md`): decoys, VulnGym cases, AI-feature cases. They need
  an explicit OK with a dollar cap. Route the model the way an org's BYOK does (`evals/shared/model-route.js`);
  never print the provider key. Never run them inside the API container.
- A test that passes on the fake model proves plumbing, not detection. Say which one you ran.

## Before you say done

- The diff touches nothing listed under "Do not change the code review".
- Each behavior change has a test that failed on the old code (revert the source, run, re-apply).
- New copy was read as a developer with no security background would read it.
- Nothing reads clean where something was not read.
