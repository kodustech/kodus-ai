# agent37 capabilities for suite shards

Read 2026-12-03 from https://www.agent37.com/docs (index: /docs/llms.txt). Pages are cited as `agents-api/<page>.md`
under that host. Nothing here was measured: no instance was created and no API key was used.

## 1. Snapshot, templates, create speed

- Snapshot is disk only. "It copies files, not memory, so running processes are not carried over."
  (agents-api/instances/snapshot.md). The source keeps running. It keeps the data disk plus every package and file changed
  outside it. Result is a template (`saving`, usable at once, `ready` after seconds to minutes).
- So no: agent37 cannot start N instances from a snapshot with processes already running. Templates are disk-only.
- `POST /v1/instances/{id}/snapshot` returns "in seconds whatever the disk holds"; `name` required; same name = next revision
  (`my-setup@1` pins one); source must be running, stopped or sleeping; `type` and `region` inherited; cpu/memory may change
  on create, disk only grows; may return `409 try_again` while saving if there is no room beside the original; storage
  $0.09/GB/month on the disk size until the template is deleted; templates are private to the workspace.
- Create speed from a template: not stated. create.md says VM type "take longer to create, since they boot a kernel" and
  `POST /v1/instances` returns 201 once `running`. Our own measure is ~1.5 to 2 min for the compose boot (unverified for the VM boot alone).

## 2. Sleep and resume

- Memory is kept: "Memory and running processes are saved, CPU and memory are released" and it "keeps its memory, bills disk
  only, and wakes on the next request" (instances/sleep.md). Not guaranteed: `502 memory_not_saved` leaves it asleep with files
  kept and processes gone (fresh boot on wake). instance-auto-sleep.md: "In-memory state usually survives a wake, but it is not guaranteed."
- Resume: "The restore itself takes a few seconds." Writing the checkpoint "takes tens of seconds on a large instance"
  and `start` returns `409 try_again` meanwhile (instance-auto-sleep.md, instances/start.md). VM page: "Wake time depends on memory size."
- Wake by `start`, an exec, or a request to a URL. Start from a stopped VM cold-boots (vm-instances.md).
- How long it is kept: no maximum. Only `auto_delete_seconds` (3600 to 31536000; null = kept until deleted) deletes it, and the
  clock runs only while sleeping or stopped (instance-auto-delete.md). A sleeping instance may be parked in cold storage;
  the wake from cold storage boots fresh, files kept, processes lost (instances/start.md).
- Cost asleep: disk only, $0.09/GB/month; a 4 GB default instance asleep is about $0.36/month; cold storage $0.03/GB/month
  (billing.md).

## 3. Clone or fork

- Yes, `POST /v1/instances/{id}/fork` (instances/fork.md): a second instance with its own id, URLs, budget, meter. "Only the
  disk is copied, not memory. Processes running in the source do not carry over, so the fork boots fresh with the same files."
- "Most forks are `running` within a few seconds," whatever the disk holds. Otherwise 202 `provisioning` (copied "the longer way").
- Same host or other: not stated beyond "a fork that can't be made beside its source".
- Source must be running, stopped or sleeping; cpu/memory change, disk only grows; keeps env, name, metadata (snapshot does not);
  counts against the memory limit; needs a day of balance. Fork of a sleeping source: the page says disk only (unverified
  whether the sleeping memory image is used; the page says it is not).
- Docker data must live on the billed disk (`dockerd --data-root "$HOME/docker"`) to survive (vm-instances.md), so baked
  images survive a fork.

## 4. Limits that shape packing

- `memory_limit_gb` counts awake memory; set by cumulative top-ups (billing.md): none 32 GB (8 instances); any top-up 40 GB (10);
  $50 200 GB (50); $250 800 GB (200); $1,000 3,200 GB (800). `instance_limit` = memory_limit_gb / 4. Top-ups $5 to $10,000.
- Over the limit: `409 instance_limit_reached` on create (instances/create.md).
- VM shapes (vm-instances.md, instance-sizing.md), compute 2.5x default: 2x4 $11.36/mo, 4x8 $22.54, 4x16 $37.08, 4x32 $66.16,
  8x64 $132.32 (disk included at 4/6/12/24/48 GB). Disk 2 to 60 GB (2x4) or 2 to 100 GB. Nothing larger than 8 vCPU / 64 GB
  is documented ("has one larger shape: 8 vCPU / 64 GB").
- Raise: top-ups raise it automatically and it never decreases; beyond 3,200 GB email vishnu@agent37.com or the dashboard chat.
  A Performance account is a paid add-on that "speeds up starts and wakes" and does not raise the limit (billing.md; terms not read).
- Regions `us`, `eu`, `ap-south`; `503 no_capacity` has no fallback to another region.

## 5. Does the cap count sleeping VMs

No. "The limit counts only awake instances. Sleeping and stopped instances don't count" (billing.md; also create.md).
A fork or a wake does count when awake.

## What this means for suite shards

Prices: VM compute is per minute (billing.md), so 4x16 $37.08/mo = $0.00085/min (730 h month); 4x32 $0.0015/min.

| Option | Time to ready per shard | Compute per shard before tests |
|---|---|---|
| Boot per shard (today) | ~2 min compose boot | ~$0.0017 (4x16), ~$0.0030 (4x32) |
| Fork of a booted instance | seconds to create, then containers restart (processes do not carry over): compose up with baked images from the copied disk, likely tens of seconds (unverified) | ~$0.0004 to $0.0009 at 30 to 60 s |
| Sleep one booted VM, wake | a few seconds, but it is one VM, not N | n/a |

- No Firecracker-style memory fork exists here. Fork and snapshot share the same limit: the disk is copied, the stack
  restarts. The gain is skipping image pulls, volume init and migrations if those were done before the fork and stay on disk.
- Per-shard saving is about 1 to 1.5 min and under half a cent of compute; the larger gain is wall time on the critical path.
- Fork adds a parent that must stay up or sleep (disk billing only). Snapshot-based templates cost $0.09/GB/month
  (12 GB = $1.08/month), already how our environment template works.
- Packing: awake memory is the cap. 4x16 shards: 40 GB tier = 2 shards, 200 GB = 12, 800 GB = 50, 3,200 GB = 200. Sleeping
  parents and warm templates cost nothing against it.
- Option to test first: take the snapshot after compose has fully booted AND the data is seeded, then check how long
  the fork needs for a ready stack. It may cut the 2 min to the compose restart time only.

## Unverified

- Create time of a VM from a template (no figure in docs); whether the fork is placed on the same host.
- Compose restart time after a fork or template create (our measure needed).
- Whether a fork of a sleeping source ever restores memory (page says disk only).
- Whether wake from a sleeping instance is fast for a stack with 10 containers and 16 GB (docs: "a few seconds", size dependent).
- Rate limits on create, fork or snapshot (not in pages read); fork concurrency; `try_again` frequency while saving.
- Performance account price and exact effect; max sleep duration beyond `auto_delete_seconds`; when cold storage kicks in.
- Pricing: this doc computes per-minute from the monthly list price; billing.md says billing is metered per minute, hourly rates not given.
