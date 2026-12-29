# Failure evidence that outlives the host

Goal: no Runtime failure loses its proof when the fleet host goes. Two cases that did: a build's registry container died mid-push (2026-12-02) and the cell's journal went with the host; a suite's service diagnostics were stored null.

## 1. Inventory

What reaches the hub today is: `claim.failed` (kind, signature, reason clipped to `MaxReason`, optional `bundle`, `phases`), stored by `claim.service.ts` `recordBootBlocker` in `runtime_claim_blockers` as one message line plus `log_tail` (40 lines of the bundle's "boot output" entry, else the reason's lines). Only a clean setup claim with a workload machine gets the full bundle (`agent/settle.go`); every other claim gets denied egress only. The bundle's other entries (service states and logs, ports, disk) feed the blocker catalog and the Run's projection, they are not stored.

| # | Failure | Decided in | Reaches the hub | Stays on the host |
|---|---|---|---|---|
| 1 | claim failed before boot (`repo_*`, `org_key`, `claim_keys`, `workdir`, `workspace_layout`, `egress_policy`, `guest_agent`, `image_load`) | `agent` `blockerErr` | kind, signature, reason | cell journal lines for the claim |
| 2 | boot failed: recipe/compose (`recipe_*`, `compose_load`, `compose_up`, `compose_up_exited`) | `agent`, `composecmd` | reason, boot output tail, setup bundle (services, ports, disk) | compose's own files, docker events |
| 3 | boot failed, OOM (`compose_up_oom`, `out_of_memory`) | `dockergvisor/up_failure.go` | signature, service state line | kernel OOM lines, cgroup counters |
| 4 | build export failure (`failed to push`) | `build.go` `logExportFailure` | registry state/exit/OOM and work-disk free, now also registry log tail, kernel OOM lines, memory available (this slice) | before this slice: registry log tail, dmesg, memory (journal only) |
| 5 | build failed in a step (RUN exit, segfault 139) | `build.go` | step lines in the error | BuildKit daemon state |
| 6 | build OOM / overDisk / stalled | `build.go` flags | error line | kernel OOM lines, builder container state |
| 7 | ready timeout (`boot_timeout`) | hub `claim.service.ts` | last `claim.progress` phases | everything the cell was doing |
| 8 | disk (`cell_disk_full`, `disk_capacity`, `disk_top_writer`, `size_*`) | `agent/disk_watch.go` | signature, reason | per-path usage beyond the top writer |
| 9 | workload change on a ready claim (OOM, exit, restart) | `agent/workload_watch.go` | `workload_state` blocker row, one line | service log tail, kernel lines |
| 10 | suite shard failure, service down | `suite-engine.ts` `diagnoseService` | cgroup memory numbers, from `/proc` and the cgroup files, each field optional (no `ps` needed; the command ends with status 0). An exec that cannot enter the exited container is answered by the cell with `container_exited status=.. exit_code=.. oom_killed=.. restarts=..` on stderr, stored as `unreadable: container_exited` with that line as `cause` | when the service is gone the read cannot happen: an explicit marker `{service, unreadable: <reason>}` is stored instead (`no_answer`, `container_exited`, `exit_nonzero`, `error`, `empty`; the `environment_down` stop adds `no_target`, `probe_failed`, `answering`), and `recordShardDiagnostics` creates an empty shard row when the host was never planned. The reader and the Run suite tab show both |
| 11 | data reset failure | `agent/data_reset.go` | reason only | the reset's output |
| 12 | fleet host lost (`cell_lost`) | hub `claim.service.ts` | one fixed sentence | the whole journal and docker state, by definition |
| 13 | `claim_not_ready`, `claim_ready_refused` | hub / agent | one fixed sentence | cell log |

Count: 13 failure kinds; before this slice 11 lose the evidence that explains them (all but 2 and 5, which carry their tool output), and with this slice 10 (4 gains its proof; 3 and 6 are the next ones, see step 3 below).

## 2. Design: the evidence bundle

1. One collector in the cell, run by `settle.go` for any failed claim (not only clean setup claims): `collectEvidence(claim, window)`.
2. Content, all bounded: the claim's last 200 cell log lines (a ring the claim logger already feeds), state of the involved containers (status, exit code, `OOMKilled`, restarts), `dmesg` OOM lines in the claim's window, work-disk free, `MemAvailable`.
3. Redaction: only through `internal/redact` (the claim's `Redactor`, then `Patterns` for lines read outside a claim, then `Clip`); the bundle's byte budget is the existing `trimLogs`. Nothing is read from env or files with secrets.
4. Transport: an entry of the existing `claim.failed` bundle (`services[]` named `evidence: <source>`), so the zod schema does not change in the first steps; a typed `evidence` field comes with step 3.
5. Storage: `runtime_claim_blockers` gains `evidence jsonb` (bounded, redacted again with `redactPatterns` by the hub); `log_tail` stays for the boot output.
6. Serving: the Run's `bootFailure` projection carries the evidence lines after `logTail`; Environment Health groups by signature as today.
7. Host lifetime: a fleet host is not destroyed while it has an open claim whose `claim.failed` was not acked, or `evidenceGraceMs` (default 60 s) passed since the host was marked for destruction; `claim.failed` acks already exist (outbox), `reconcile.ts` and the pool scale-in ask the hub store before `provider.destroy`.
8. For a host lost without notice the cell cannot help: the heartbeat's last `workload_state`/phases are the evidence, and the doc names that limit.

Steps: (1) this slice, build export evidence in the error text, Go only; (2) collector for every claim failure with container state and dmesg; (3) typed field + `evidence jsonb` + projection; (4) host grace; (5) suite service-down diagnostics through the cell (read from the host, not by exec inside the dead service).

## 3. First slice (implemented)

`dockergvisor/export_evidence.go`: on a failed export the build's error gains `kodus evidence:` lines: registry log tail (10), kernel OOM lines since the build started (10, from `dmesg --time-format iso`, or a line saying the kernel log is unreadable), host memory available. Lines pass `redact.Patterns` and `redact.Clip` (300). They ride in the error, which the cell's bundle already sends as the "boot output" and the hub already stores as the blocker's `log_tail`, so no protocol or hub change was needed. Limits: only a clean setup claim sends the boot output tail (see step 2 for the others); the hub keeps the last 40 lines.
