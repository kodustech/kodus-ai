---
name: kody-runtime
description: Orientation for any work on Kody Runtime (apps/runtime, apps/runtime-cell, libs/runtime, libs/runtime-publish, runtime screens in apps/web, the dev stack on agent37 hosts). Use it before changing Runtime code, before diagnosing a Run, a setup, a template, a suite or a host that misbehaved, and whenever someone asks why a Run failed, was slow, gave a wrong verdict, or "where do I change X" in the Runtime. It says what the product must do, which part owns each step, which switch changes what, how to find where a Run stopped, and what is proven live versus only written.
---

# Kody Runtime: where to look and what to touch

The Runtime is ~200k lines (TypeScript control plane, Go cell) and 30+ design docs. Nobody holds all of it in their head, and
guessing is what has cost the most time: days went into symptoms while the cause was one cell flag that was off by default
and was already written down in a doc nobody acted on. So work from the map and from evidence, not from memory.

## What the product must do

On `@kody runtime` in a PR, boot the customer's app twice (base and PR head) on isolated cell hosts, have the planner pick
probes for what the PR changed, run them on both sides, and let a deterministic gate say regression / no regression /
inconclusive. Publish that to the PR as one comment and a check. The same machinery runs a repo's e2e suite in shards (the
CI direction). A verdict is only worth something if it is right: a wrong "regression" is worse than "could not test".

## The map (read in this order, only what the task needs)

1. `docs/runtime/README.md`: index of every Runtime doc with its status (implemented / partial / proposal / obsolete). A
   proposal is not behavior; check the status line at the top of a doc before trusting it.
2. `docs/runtime/run-path.md`: one Run step by step: which process and function, the row or log line that proves the step
   happened, how it fails, which knobs change it, and the live status of each step. Its "A Run failed: where to look"
   table maps every failure cause to the first query to run.
3. `docs/runtime/knobs.md`: every flag, env var, pool field and hard-coded limit, with its default. Start from its
   "Defaults that bite" list when a path that should work silently does not (cache, build state, egress, timeouts).
4. `docs/runtime/architecture.md`: processes, boundaries, who writes each store, where new code goes.
5. The module's own `AGENTS.md` (each directory with source has one): the rules for changing that module. Package
   rules: `apps/runtime/AGENTS.md`, `apps/runtime-cell/AGENTS.md`, `libs/runtime/AGENTS.md`.
6. `docs/runtime/dev-agent37.md`: the dev stack on a VM with agent37 hosts, and how to deploy to it.

## Diagnosing a Run (do this before reading code)

Run the trace on the dev stack VM. It is read-only and ends with the first milestone the Run did not reach:

```bash
ssh <vm> 'bash -s' -- <run-id-prefix|latest> [--logs] < scripts/runtime/run-trace.sh
```

It prints the Run row, its phases, the template the environment had, host demand and host lifecycle, each side's claim
(admitted, ready, release reason), blockers the cell reported, steps by side, the report fields the gate used
(`bootFailure`, `buildSteps`, `capacityWaitMs`, probes, findings), the PR image and suite shards, then "Stopped at":

The labels are run-path.md step numbers (section 1 of that page), so "steps 11-12" there is the same as here.

| Stopped at (run-path steps) | Look at |
| --- | --- |
| 1-8 trigger, admission, cell choice | the product worker's outbox and trigger skip reason; `runtime_admission_requests` |
| 9 fleet host | `runtime_pool_demand`, `runtime_hosts`, `runtime_host_events`; runtime-fleet logs; pool YAML |
| 10 hub admission | hub memory admission and cell reservation (`cell-memory.ts`, `claim.service.ts`, `cell-directory.ts`) |
| 11-12 cell boot, settleBoot | the claim's reason, `bootFailure` (its `cause`), `coldStart`; on the host `journalctl -u kodus-cell`. A PR that never booted can still be published as a regression (`settleBoot` in `run-orchestrator.ts`): read the cause before trusting the verdict |
| 13-14 planner, replay | planner output, `uncovered` / `noProbeCause` in the report |
| 15-18 gate, verdict | gate inputs in the report; `libs/runtime/gate` |
| 20-22 publish | `libs/runtime-publish`, the product worker |

Timeouts are rarely the number you expect: a Run's boot wait is the setup's measured boot times `RUN_BOOT_MEASURED_MARGIN`, capped (knobs.md, constants).

Then take the step's row in run-path.md to the code. Find the cause in data or logs before you change anything, and say
which record showed it.

## Changing code

- Find the step in run-path.md, then the module's `AGENTS.md`. Respect the layering there (hub never imports worker,
  fleet reaches the hub only over `/internal/fleet/*`, domain rules live in `libs/runtime`).
- A bug fix comes with a spec that fails without it. Stores, workflows and hub listeners also need the integration
  specs against real Postgres (`RUNTIME_IT_DATABASE_URL`, `--runInBand`) before a deploy.
- A new knob goes into the config file of its process with validation, and into `docs/runtime/knobs.md`. A default that
  disables a core path goes in its "Defaults that bite" list.
- After moving or re-importing a module: `node scripts/runtime/module-docs.mjs --write` (the pre-push hook checks it).
- Cell (Go) changes reach agent37 hosts only through a new cell base template (`scripts/runtime/dev-agent37/build-cell-base.sh`); a pool apply switches hosts to it, and
  templates of the old base are rebuilt. Control plane changes reach the dev stack by deploy plus container restart;
  never restart in the middle of a Run or a template build.

## Proving a change

"Done" means seen working through the product on the dev stack, not tests alone: `@kody runtime` on a connected repo,
then `run-trace` on that Run, and the step you changed shows its proof signal. Update that step's Status in run-path.md
with the date and what showed it. If a step is still unproven, say so; do not round "probably works" up to "works".

## Guardrails that keep coming up

- Customer code runs only on agent37 hosts; the control plane runs on AWS / the runo VM.
- Only code leaves the machine: no customer names, org/run ids, IPs or logs in commits, fixtures or docs.
- Never read `.env*`, agent37 keys or `.runtime-certs` secrets; read only the config keys you need.
- Don't touch `libs/llm` from Runtime work.
