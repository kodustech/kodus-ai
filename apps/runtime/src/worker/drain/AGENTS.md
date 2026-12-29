# apps/runtime/src/worker/drain

One runtime-worker task's life as a DBOS executor: its liveness row, its fence, and its drain when a newer task of another release in its slot is up. It runs in the runtime-worker, wired by `worker/runtime-worker.module.ts` (`RUN_ENGINE_EXECUTORS`) and driven by `RunEngineService` (`worker/dbos`), which implements `DrainTarget`. How deploys and dead executors are handled end to end: [docs/runtime/run-path.md](../../../../../docs/runtime/run-path.md), "Deploys and dead executors".

## Owns
- `executor-lifecycle.ts` `ExecutorLifecycle`: `register` (the row, before DBOS launches, and the 15 s heartbeat `beat` from then on, on its own timer), `start` (the drain timer `drainTick`, auto only; the next beat marks the launch started), `maySweep` (with auto only: a live, non-draining executor of the latest release maintains, and a refusal is logged at warn every 5 min; a fixed id is never gated), `assertOwned` (the step fence), the drain (`drain.started` ... `drain.done` / `drain.cap_reached`, `drain.resumed`); `amqpIntake` (cancel the broker consumers once each, re-attached ones too; resume only the cancelled ones; count in-flight deliveries).
- `executor-identity.ts` `resolveExecutorIdentity`: `RUNTIME_EXECUTOR_ID=@auto` becomes `<ServiceName>-<ECS task id>` from the task metadata, once, in `worker/main.ts` before Nest starts; the ECS service name is the slot. No ServiceName, or one that cannot make an id: refuse to boot.
- `ecs-protection.ts` `EcsTaskProtection`: ECS scale-in protection through the agent; on with `auto` when ECS set `ECS_AGENT_URI`, off otherwise. Needs `ecs:UpdateTaskProtection` and `ecs:GetTaskProtection` on the task role, and ECS agent >= 1.65.0 on EC2.
- `DRAIN_MAX_MINUTES` (150) and `DRAIN_CALL_TIMEOUT_MS` (60 s, one drain call) in `executor-lifecycle.ts`; `executorLifecycleIdentity`: the identity the module builds the lifecycle from.

## Does not own
- The liveness table and its queries: `shared/persistence/executor-registry.ts` (`PgExecutorRegistry`, `ExecutorLiveness`), migration 86.
- What the sweep does with an orphan (recover, move, end): `worker/dbos/run-engine.service.ts` (`sweep`, `orphanOf`).
- The settings: `shared/config.ts` (`AUTO_EXECUTOR_ID` = `@auto`, `executorAuto`, `ecsTaskProtection`, `assertExecutorSlot`). No env var of ours beyond `RUNTIME_EXECUTOR_ID`: the rest is set by ECS. `EXECUTOR_SELF_FENCE_MS` (2 min) and the 3 min TTL are in `shared/persistence/executor-registry.ts`.

## Rules and limits
- A fixed `RUNTIME_EXECUTOR_ID` never drains, never fences and never marks its launch started: the row is a record. That holds even when an `@auto` row's slot (the ECS service name) equals the fixed id, as prod names them. The other direction does not hold by itself: a fixed-id task sweeps with the release-only rule and ends an `@auto` task's in-flight Runs of another release, so the switch to `@auto`, and a rollback from it to a fixed id, must not overlap (min 0 / max 100), see run-path.md.
- Prod workers deploy with min 0 % / max 100 % and one task per service (kodus-infra `stacks/aws/runtime-control-plane/ecs.tf`). With `@auto` and protection granted, every deploy under 0/100 stalls: the old task renews protection until it is drained, and it drains only once a newer task is up, which max 100 never starts. So the IAM grant and the move to min 100 / max 200 go together, right after the switch deploy (that deploy works at 0/100 because a fixed-id task never protects itself). Max 200 without the grant overlaps unprotected: ECS stops the old task mid-drain. A rollback from `@auto` to a fixed id clears protection first (see run-path.md).
- `@auto` assumes a drain is between releases: a task drains only for a newer task of another release in its slot that launched and beat since (`started_at`, migration 86). Tasks of one release never drain each other (desired count > 1 is fine); `drain.same_release_peers` says so at warn. A deploy that keeps the release name therefore leaves the old task running and protected, and ECS waits on it: give every deploy a new `RUNTIME_RELEASE_VERSION`.
- The heartbeat runs on its own timer from the registration (before `DBOS.launch`), never on the workflow path, never behind a drain call, and never throws into either. A failed beat is logged (`executor.heartbeat_failed`).
- Fencing exits the process: a row taken over by a newer launch of the same id always; with `@auto` also a last accepted beat sent more than 2 min ago (monotonic clock; peers read it dead at 3 min), and any step once drained.
- Drain stops the broker consumers, the timers and DBOS dispatch at once, and only then marks the row draining; it cancels consumers again on every step (a broker reconnect re-attaches them). The drain moves nothing: each workflow has one mover, the newer release's sweep, so two processes never cancel and rewind the same one. A draining row serves no release, so old-release work still queued, or enqueued under it by a running workflow (the fork gate's approved Run, durable admission's executions and attempts), is unserved at once: the next sweep pass moves a never-booted Run (ends it with durable admission; one the old task dequeued before its dispatch stopped is read again and left to it), and any other such workflow waits ENQUEUED for an executor of that release. Fork gates do not hold the drain: once the task is drained, the sweep recovers and moves them.
- A drain step that fails is retried on the next tick; the cap is checked before any step. Done = dispatch stopped again, count 0 twice, then drained. Past the cap: fenced, protection cleared, drained, exit. If the newer task dies before this one is drained, intake comes back (`drain.resumed`, never from drained).
- Protection is never thrown on: a failure is logged at warn once per reason and only delays a stop; the drain never waits on it.

## Where new code goes
- The fleet's drain (its own `app = 'fleet'` rows): reuse `ExecutorRegistry` from `shared/persistence`; move `ecs-protection.ts` to `shared/` when a second process needs it.

## Tests
- `API_NODE_ENV=test npx jest apps/runtime/src/worker/drain` (no services); on Postgres: `shared/persistence/executor-registry.integration.spec.ts` (the table), `worker/drain/executor-lifecycle.integration.spec.ts` (drain and resume on the table), `worker/dbos/release-overlap.integration.spec.ts` (two releases in two processes), `worker/dbos/run-engine.drain.spec.ts` (drain and sweep across a deploy: one mover per workflow, no services), `worker/dbos/dead-executor-recovery.integration.spec.ts` (a dead task's setup recovered by the sweep).

<!-- module-map:start (generated by scripts/runtime/module-docs.mjs; do not edit) -->

## Module map

Files (3, tests apart): `ecs-protection.ts`, `executor-identity.ts`, `executor-lifecycle.ts`

Imports these Runtime modules:

- [`apps/runtime/src/shared`](../../shared/AGENTS.md)
- [`apps/runtime/src/shared/persistence`](../../shared/persistence/AGENTS.md)

Imported by:

- [`apps/runtime/src/worker`](../AGENTS.md)
- [`apps/runtime/src/worker/dbos`](../dbos/AGENTS.md)

<!-- module-map:end -->
