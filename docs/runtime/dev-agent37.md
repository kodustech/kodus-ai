# Run the Runtime dev stack on a VM with boat hosts

> Status (checked against code 2026-12-01): implemented. `scripts/runtime/dev-boat-up.sh` and its templates exist with the flags described (`--public-host`, `--org`, `--boat-key-op`, `--image-store`, `--cell-base`, `--dry-run`, `--skip-llm-check`).

One command starts the whole dev stack on your own VM (Docker, Linux) and points its Runs at boat hosts. It replaces the hand-made `~/fleet` files.

## Quickstart for a teammate (checked 2026-12-01)

Each item is yours to get with your own accounts; nothing below is shared in the repo.

1. **Boat access.** Membership in the Kodus boat org (the cell bases are its saved snapshots) and the boat API key from the 1Password item "Kody Runtime dev - boat.env". Pass it with `--boat-key-op op://<vault>/<item>/<field>` (uses `op read`), never `op document get`.
2. **A VM.** Linux with Docker and this branch checked out (a runo VM works: `runo up --here`). Open TCP 3410 to the boat hosts with a dedicated security group (see "Manual steps"); the UI, API and webhooks use 3000, 3001 and 3332.
3. **An LLM with quota.** The dev OpenAI and OpenRouter keys are out of credit. Use the team's LiteLLM gateway (see "The LLM"); it is the only provider verified on 2026-12-01.
4. **A GitHub token for the test repository** (see "Connect a repository"). Dev cells run with `-dev` and download the code with it.
5. Run `scripts/runtime/dev-boat-up.sh --public-host <ip-or-dns> --org <org-uuid>` (start with `--dry-run`), then follow "Connect a repository" and "Check it".

## You need

- A VM with Docker and this repo checked out, reachable on a public IP or DNS name (ports 3000, 3001, 3332 for the UI, API and webhooks).
- The boat API key, in 1Password (pass `--boat-key-op op://<vault>/<item>/<field>`, which uses `op read`) or in `BOAT_API_KEY`. Never read it with `op document get` (it writes the content to stderr, so it lands in your terminal and logs) and never `cat` `~/fleet/boat.env`. The script writes the key only to that mode-600 file.
- A working LLM for the Runtime planner (see "The LLM").
- The org uuid your Runs belong to (optional: with one org in the dev DB the script picks it).

## Run it

```
scripts/runtime/dev-boat-up.sh --public-host <ip-or-dns> [--org <uuid>[,<uuid>]] \
  [--boat-key-op op://<vault>/<item>/<field>] [--image-store https://<registry>] [--dry-run]
```

`--dry-run` shows the plan: it renders the files to a temp dir and prints every step, touching nothing and reading no key.

It does, in order:

1. Writes `~/fleet/boat.env` (mode 600, `RUNTIME_BOAT_API_KEY`). The key is never printed.
2. Runs `scripts/runtime/dev-ca.sh` when `.runtime-certs/` is missing or was made for another host (the hub certificate carries the public host).
3. Renders `~/fleet/compose.fleet.yml` and `~/fleet/compose.web-origin.yml` (public URLs, `API_CLOUD_MODE=false`, `RUNTIME_DEV_ALLOW_PAT_DOWNLOAD=true`, the GitHub webhook URL) and `.runtime-certs/pools/boat-dev.yaml` from `scripts/runtime/dev-boat/*.tmpl`.
4. Checks the LLM settings (variable names only, no values are read or printed) and stops with a message when they are missing.
5. Starts the stack with the `runtime` and `runtime-fleet` profiles, then restarts `kodus_runtime_hub`, `kodus_runtime_worker` and `kodus_runtime_fleet`. They run ts-node from the mounted code and their compose definition does not change, so `up -d` alone leaves an old process running (an old worker once dead-lettered a setup as `invalid_command`). It waits for `runtime-hub listening` after the restart and sets the orgs' release track to `alpha`.
6. Runs `runtime-fleet apply` and checks the pool row (database `kodus_runtime`, schema `runtime`) has the cell base. Editing the pool file alone applies nothing.

Re-running is safe: it rewrites the files and applies the pool again.

### Warm hosts (off)

Every Run on the dev pool waits about five minutes for a host made from the environment's template. To keep a ready host per environment, edit `scripts/runtime/dev-boat/boat-dev.yaml.tmpl`: replace its `perRun:` line with the commented one below it (`warm: { perEnvironment: 1, idleMinutes: 30, maxHosts: 2 }`), re-run the script (it applies the pool), and run the environment once so its template is built and its Run is seen. The next Run of that environment binds a warm host. Each waiting host bills $0.072 an hour for at most `idleMinutes`; boat's 12 starts a minute, 60 an hour and 200 a day are shared with Runs (the top-up leaves a reserve). Remove the line and re-apply to turn it off: waiting hosts are taken back within a minute. See `host-providers.md` 7.0.1. A Run whose sides get a host each (an environment too big for one host, or `ownHostPerSide: true` in `perRun`) takes one warm host per side: use `perEnvironment: 2`.

### Kept build hosts (off)

A template build starts with a cold Docker cache. With `keepBuildHost: { maxHosts: 2, idleDays: 7 }` inside the pool's `perRun` (see the comment in `boat-dev.yaml.tmpl`), the build host of a good template build is stopped, not destroyed, and resumed for the same environment's next build, so its images and BuildKit cache survive. A stopped host bills no compute. Remove the setting and re-apply to turn it off: the sweep destroys the kept hosts within ten minutes. To prove it live: build an environment's template twice (change its recipe between them), and read `template.built` (`source: kept` on the second) and the build time. Open until it is run: the cell's boot unit must pick up the bootstrap file written after a resume; if it does not, the second build logs `template.kept_resume_failed why=not_registered` and the next one creates a host. See `host-providers.md` 8.2.3.

## The cell base

`BOAT_CELL_BASE` is one variable at the top of the script (default `kodus-cell-dev-1c9857d97-gvisor-v54`). Pass `--cell-base <snapshot>` to use another one, or bump the default when a new cell image is published, then re-run. The name must be a saved snapshot boat still holds (`boat snapshots`): a default boat no longer holds leaves the pool with hosts that never boot.

These dev bases start the cell with `-dev` (personal-token downloads), so the hub must accept dev cells: `RUNTIME_DEV_ALLOW_INSECURE_CELLS` defaults to `1` in `docker-compose.dev.yml`. Customer code runs only on the pilot base without `-dev` (`docs/runtime/pilot-runbook.md` sections 9 and 10).

## Check the cell flags (build state)

The dev base is built by the host installer (`cell-host.sh`, outside this tree), and this repo has no source for its `CELL_ARGS`, so what a base runs with is read on a host made from it, not assumed. `run-path.md` row 11 recorded the PR side's build cache used 0 of 18 times with the state off; whether `kodus-cell-dev-1c9857d97-gvisor-v54` runs `-gvisor-build-state` and `-gvisor-build-state-views-dir` is not proven by anything in the tree.

1. Create one throwaway host from the base (`boat new --from <base> --type large --no-env --json`), then, from a machine with ssh to it, run the read-only check:
   `scripts/runtime/dev-boat/cell-flags-check.sh <ssh-target>`
   It prints the flags of the running cell (value shown only for an allowlist of non-secret flags, every other flag as `<hidden>`), the `cell.yaml` key names, and the journal's `build.state.store` and `build.cache.input mode=` lines.
2. Needed on the dev base: `-gvisor-build-state` and `-gvisor-build-state-views-dir /var/tmp/kodus-cell-views` (a local ext4/xfs/btrfs path, never the FUSE work dir; `build-cache.md` section 1, `knobs.md` rows 1-2). Also worth reading: `-gvisor-mem-limit`, `-gvisor-max-builds`, `-gvisor-claim-limits`, `-gvisor-mem-ready`, `-gvisor-warm-fork-reset` (`knobs.md` rows 9-10).
3. If either build-state flag is missing, on that throwaway host run `sudo bash pilot-base.sh --build-state-only` (`scripts/runtime/dev-boat/pilot-base.sh`: checks the views dir is not FUSE and takes an overlay upper layer, adds the two flags to every `cell.env`, leaves `-dev` alone), re-run the checker after `sudo systemctl restart kodus-cell`, then `boat stop`, `boat snapshot <id> <new base name>` and pass `--cell-base <new base name>`. The base stays unfixed until someone does this on boat.
4. Optional: `sudo /opt/kodus-cell/current/bin/cell preflight -config /etc/kodus/cell/cell.yaml $(sed -n 's/^CELL_ARGS="\(.*\)"$/\1/p' /etc/kodus/cell/cell.env) -network`. With the state on it reports a `disk-build-state` check; no such check means the flag is off.
5. Proof on a Run: the first `@kody runtime` after a setup of the default branch logs `build.cache.input mode=state_seed` on the cell; a PR build then logs `mode=state` (not `exported`, `cold`, `state_seed_exported`), `build.state.store` shows `view=overlay views=/var/tmp/kodus-cell-views`, and `build.state.fallback` does not appear. The PR side's `claim.ready` time falls from the recorded 12-36 min cold build toward the minutes a state view costs (`build-cache.md` section 1: 0 ms of view time in the demo-twenty PR boot).

## The LLM

The Runtime planner calls the product LLM gateway on `kodus-api`, which uses the org's BYOK model or, without one, the env model. With neither, the first Run dies with `AUTH_INVALID`. The script checks that `.env` / `.env.local` set `API_LLM_PROVIDER` and its key (`API_LLM_API_KEY`, or the provider's own key variable; `API_LLM_BASE_URL` for `*_compatible` providers). See `.env.example`.

- Dev LLM keys can be out of credit. The Runtime needs a provider that works, for example the team's LiteLLM gateway set up as the org's BYOK model in the UI.
- If the org has a working BYOK model and the env has none, pass `--skip-llm-check`.
- Verified on 2026-12-01: in the UI, **AI providers** → add an **OpenAI-compatible** provider with base URL `https://litellm.kodus.io/v1` and the LiteLLM dev key from the team vault, add the model **Deepseek V4.1 Flash** (`opencode_go/deepseek-v4.1-flash`), click **Test**, then in **Routing** make it the **Default model** and save. The `chatgpt/*` models of that gateway sit on a subscription with a weekly limit; when it is spent the Run ends with the provider-quota cause and the date it resets.

## Connect a repository

1. In the UI, connect GitHub with a personal access token that can read the test repository and write pull request comments (the stack sets `RUNTIME_DEV_ALLOW_PAT_DOWNLOAD=true`, so the cell downloads the code with it). A PAT cannot write check runs: the Run publishes its comment and skips the check.
2. **Kody Runtime** → create an environment with the repository, turn Runtime on for it, and click **Set up**. The setup reads `.kodus/workspace.yaml` (or `.kodus/workspace.runtime.yaml`) on the default branch, or writes one; it ends `active` (a first setup takes 10 to 40 minutes).
3. The environment's template builds after the setup (`select state from runtime.runtime_env_templates order by updated_at desc limit 1` in `kodus_runtime` shows `building`, then `ready`). You do not have to wait for it: a Run asked meanwhile waits for the template, within its own deadline, and its page says "waiting for the environment to be prepared". If the build ends `failed`, the Run ends `could_not_boot` with a blocker that says the environment's setup failed; fix the setup and run it again.
4. Comment `@kody runtime` on a pull request of that repository.

The worker and fleet restart with the stack (step 5 above), and the dev stack's `RUNTIME_RELEASE_VERSION` defaults to `development`. A shared or long-lived stack with Runs in flight needs a new `RUNTIME_RELEASE_VERSION` for this release (new durable steps: `uncovered:unreachable`, `template.build:<n>`, `clock.after_template`, `template.after`; `run-path.md` section 5), or it must be deployed with no Run in flight.

## Manual steps

- Port 3410 (the runtime hub) must be reachable from the boat hosts. The script never edits cloud firewalls. On runo VMs the shared security group cannot be edited: create a dedicated security group that opens only inbound TCP 3410 (to the boat hosts' addresses, or the range your team uses) and attach it to the VM as an extra group.
- Set the environment's machine size in the UI. `medium` now places the base and PR sides on separate hosts automatically; there is no need to shrink the recipe to 7 GB per side.
- Comment `@kody runtime` on a PR of a connected repo.
- With `--image-store`, the registry itself (certificate, `docs/runtime/shared-image-store.md`) is yours; the script only writes the hub's signing key and the pool block.

## Check it

```
docker logs kodus_runtime_hub 2>&1 | grep 'runtime-hub listening'
# Runtime tables are in the kodus_runtime database, not $POSTGRES_DB.
docker exec db_postgres sh -c 'psql -U "$POSTGRES_USER" -d kodus_runtime -c "select pool_id, provider, spec::text like '"'"'%<base>%'"'"' as has_base from runtime.runtime_host_pools"'
```

## Build a new cell base

A cell (Go) fix reaches the boat pool only through a new base snapshot. `scripts/runtime/dev-boat/build-cell-base.sh` makes one from an existing base:

```bash
BOAT_HOME=/tmp/kb scripts/runtime/dev-boat/build-cell-base.sh \
  --from kodus-cell-dev-1c9857d97-gvisor-v54 --to kodus-cell-dev-1c9857d97-gvisor-v55 --dry-run
```

Drop `--dry-run` to run it. It builds `cmd/cell` for linux/amd64 (the release flags), creates a host from `--from`, removes `/home/user/stage` (a base keeps the stage of its own build and can silently install old binaries), pushes and installs the binary atomically (the previous one stays as `cell.prev`), checks the sha256 and `cell -version` on the host, fails if `CELL_ARGS` lost `-gvisor-build-state` (or `-dev` on a dev base; `--allow-no-build-state` skips the first), runs `cell preflight`, removes the stage again, stops the host and snapshots it. Use `--cell-binary <path>` for a binary you built yourself.

- `BOAT_HOME` is the `HOME` the boat CLI runs with: on macOS a long ssh socket path fails, so point it at a short symlink to `~/Library/Application Support/ascii`.
- It never deletes a snapshot (saved quota is 20) and prints no boat key. On failure it leaves the host and prints the `boat stop` command. After success the host is only stopped: `boat delete --yes <id>` it once the snapshot is listed.
- `--template-build-runtime runc` adds `-gvisor-template-build-runtime runc` to `CELL_ARGS`: a host of the base bound to an environment template builds outside gVisor, every other host keeps it (`knobs.md`). The preflight of step 9 runs with the flag.
- `--claim-limits required` (off by default) turns on `-gvisor-claim-limits required` with the cgroupfs backend, so a claim's services share one aggregate ceiling (the claim's size) instead of memplan's fixed per-service split (a 15 GB claim gave an app 9.5 GB while postgres, mongo and memcached sat on 512 MB each). It adds the three flags to every `cell.env`, refuses a base whose `CELL_ARGS` has `-gvisor-warm-fork-reset` or `-memory-admission=false`, runs `claim-limits-ensure.sh` on the host (Docker `native.cgroupdriver=cgroupfs` and a restart, runsc `--oci-seccomp`, `/sys/fs/cgroup/kodus-claims` delegated again at every boot by `kodus-claim-limits.service`), and fails the build unless the cell's own preflight passes `claim-limits-socket`, `claim-limits-cgroup` and `claim-limits-root`. The check passes with `--workload-runtime runc`: the preflight reads runsc's args, not the workload runtime. A suite shard keeps its full ceiling; a Run claim settles to what it holds plus room and never rises (`knobs.md` `-gvisor-mem-ready`).
- Then run `scripts/runtime/dev-boat-up.sh --cell-base <new name>` or bump `BOAT_CELL_BASE`.

### Smoke a base before using it

The preflight cannot test the cell's real work, so a broken base used to show on a 40-minute Run. `scripts/runtime/dev-boat/smoke-cell-base.sh <snapshot> [--expect-version dev-base/<sha9>]` (or `build-cell-base.sh ... --smoke`, which runs it on the new snapshot and exits 1 if a stage fails) makes one throwaway large host from the snapshot, runs six numbered stages, prints PASS/FAIL with the seconds and one evidence line each, and stops the host (never deletes it):

1. `docker info` lists `runsc` (it reloads docker if not; needing the reload is a FAIL, the base is not self-sufficient). boat restores the snapshot's files after dockerd started, so dockerd never reads the snapshot's `daemon.json`; a gvisor base built by `build-cell-base.sh` carries `kodus-docker-runtimes.service` (`docker-runtimes-ensure.sh`), which reloads Docker before enrollment and the cell, and the build fails unless `docker info` lists runsc. It also carries `kodus-cell-start-retry.timer` (`cell-start-retry.sh`): a unit the cell requires that fails its first start at boot fails the cell's start job with result `dependency`, which the cell's `Restart=` does not cover; the timer starts the cell again every 20 s until it has been active once since boot, at most 12 times, logging `cell.start_retry` with the failed units. `cell preflight` names the case (daemon.json declares runsc, the running dockerd lacks it) and says to reload Docker.
2. A runsc container reaches another runsc container by IP on a user network.
3. The cell's pinned registry image (read from `cmd/cell/config.go`), with the flags of `dockercli.RunRegistry` (`--memory 4g --read-only --tmpfs /tmp:size=64m`, no capability), takes a 1.5 GB blob from a runsc client and is not OOMKilled.
4. BuildKit under runsc builds twice with the cell's exact `--export-cache`/`--import-cache` strings (read from `dockercli.go`) to a registry container: the registry must hold the cache manifest and the second build shows CACHED steps. The cell's builder image is private on ghcr, so the smoke falls back to upstream rootless BuildKit at the version `builder-image/Dockerfile` patches.
5. `cell -version` on the base starts with `--expect-version`.
6. `boat stop` then `boat resume`: Docker images survive and `kodus-cell-enroll.service` is `activating` (waiting for `/tmp/kodus-enroll.json`) with no identity cert. On 2026-12-02 one resume kept the running VM (uptime did not reset) and a later spike kept it 1 time in 4: a resume on another physical machine boots cold. Both are fine here, the smoke reports which happened, and `--require-reboot` makes a kept machine a failure. See `host-providers.md` 13.1.

It takes about 3 minutes on a ready host plus the host start. The script reads the cell's flags from the source and exits 2 if they moved (update its registry and build flags). `--host <id>` reuses a host you made (left running) and `--only 3,4` runs some stages.

## Firecracker test pool (M0)

Goal of M0: the dev cell on boat runs one environment on Firecracker microVMs instead of docker-gvisor, in a separate pool (`boat-dev-fc`, next to `boat-dev`, which is not touched), and a small demo app Run passes with a memory reset of about 0.2 s. Proven so far only on an AWS KVM host (`isolation-p3-snapshots.md`, "A whole Run through the hub protocol"); boat `large` hosts have `/dev/kvm` (nested, AMD EPYC `svm`) but nothing here has run a cell on them yet. `-isolation-backend firecracker` forces the microvm driver even though `microvm.RunsEnvironments` is false (that constant only stops `auto` from choosing it).

### What a host made from `kodus-cell-dev-6a2c242c6-gvisor-v55` lacks

| Need | On v55 | What gives it | Done by |
| --- | --- | --- | --- |
| microVM kit (`bin/firecracker`, `bin/jailer`, guest kernel, `sandbox.ext4`, `environment.ext4`, `kody-guest` as init, `manifest.json`) | absent (a gVisor base has runsc and Docker only) | the signed OCI kit `ghcr.io/kodustech/kodus-runtime-microvm-kit@<image digest>`, installed in `/var/tmp/kodus-fc/kit`; the sha256 of its `manifest.json` is the cell's `-firecracker-kit-digest` (from the kit job's run summary in `runtime-cell-release.yml`, never from the artifact) | `fc-host.sh kit` |
| Cell flags | `-isolation-backend` is `gvisor` or unset; `-gvisor-*` flags set | `-isolation-backend firecracker -firecracker-kit -firecracker-kit-digest -firecracker-state-dir -firecracker-data-gb -host-policy dedicated`; kept as they are: `-dev`, `-egress-control`, `-observer http`, `-observer-*`, `-local-ca`, `-memory-*` | `fc-host.sh args` |
| Flags to remove | the cell refuses at start every flag only docker-gvisor reads when it runs microvm (`cmd/cell/drivers.go` `flagOwners`), on the command line and in `cell.yaml`: every `-gvisor-*` (build state, memory limits, claim limits, `-gvisor-egress-container`, images), `-browser-explore`, `-docker-data-root`, `-disk-min-free-gb`, `-disk-per-run-free-gb`, `-disk-outer-path`, `-disk-ready-grace`, `-sandbox-memory-mb`, `-sandbox-cpus`, `-sandbox-guest-trace` | the rewrite drops them (names printed, never values); `build-cell-base.sh` fails if its list drifts from `flagOwners` | `fc-host.sh args` |
| State disk | none: `-firecracker-state-dir` must be on XFS `reflink=1` or btrfs, with a short path, and on a direct-I/O loop device when it is a loop file (a boat root disk is not XFS) | a sparse image `/var/tmp/kodus-fc/state.img`, `mkfs.xfs -m reflink=1`, mounted on `/mnt/kfc` through `losetup --direct-io=on` by `kodus-fc-state.service`, ordered before `kodus-cell.service` | `fc-host.sh state` |
| `/dev/kvm` access | `/dev/kvm` exists on `large`; owner and mode not read | the jailer needs root, so the cell unit must run as root and no `kvm` group is needed; `fc-host.sh facts` opens `/dev/kvm` read-write, asks `KVM_GET_API_VERSION` (12) and fails if the unit's `User=` is not root | `fc-host.sh facts` |
| Host tools and devices | `ip`, `sysctl` likely; `nft`, `mkfs.xfs` unknown; `/dev/net/tun` unknown | `apt install nftables iproute2 procps xfsprogs python3`, `modprobe tun` | `fc-host.sh packages` |
| nftables and taps | nothing to set up | the cell makes them at start (`placement/hostnet`: a bridge per claim, a tap per machine, one nft ruleset, the `kodus-egress` dummy interface `10.212.255.1`, the `DOCKER-USER` accept for `kfb+`); it needs `nft`, `ip`, `sysctl` and tun | the cell |
| cgroup v2 with `memory cpu pids` at the root | not read | checked; a missing controller fails the build and needs a manual fix | `fc-host.sh facts` |
| Host policy | `-host-policy` unset: a microvm cell defaults to `shared`, which refuses a host with SMT, KSM, swap or an unmitigated CPU bug | `-host-policy dedicated` (warn only): fine for a dev pool where every sandbox is one org's, not for customer code | `fc-host.sh args` |
| Egress data plane on `10.212.255.1` (53, 80, 443) | UNKNOWN. On gVisor the egress is a container that joins every claim network (`-gvisor-egress-container`); the installer that sets it up (`cell-host.sh`) is outside this tree | a microVM claim reaches only that host address. Step 6 checks that something listens there; without it, anything a boot pulls from the network fails | not done by these scripts |
| Reaper unit | `kodus-cell-reaper.service` runs `-driver docker-gvisor` | left as it is: its pass finds no gVisor machines; the cell itself reaps microVM leftovers at start (`reapAtStart`) | not changed |

### Steps

All from the dev VM, in the repository on this branch. `BOAT_HOME` is a short symlink as in "Build a new cell base".

1. **The kit's two digests.** In the `runtime-cell-release` run that built the kit (job `microVM kit to GHCR, signature, manifest digest`) read the image digest and the manifest digest (`-firecracker-kit-digest`). If the package is private or no release exists, build the kit on any Docker host (`docker buildx bake runtime-microvm-kit`, see `apps/runtime-cell/microvm-kit/README.md`), extract it (`docker create` and `docker cp <container>:/kit ./kit`) and use `--kit-dir ./kit --kit-digest sha256:<shasum -a 256 kit/manifest.json>`.
2. **Build the base** (the dry run first, then the same command without `--dry-run`):
   ```
   SHA=$(git rev-parse --short=9 HEAD)
   BOAT_HOME=/tmp/kb scripts/runtime/dev-boat/build-cell-base.sh --backend firecracker \
     --from kodus-cell-dev-6a2c242c6-gvisor-v55 --to kodus-cell-dev-$SHA-fc-v1 \
     --kit-image ghcr.io/kodustech/kodus-runtime-microvm-kit@sha256:<image digest> --kit-digest sha256:<manifest digest> --dry-run
   ```
   It builds the cell, makes a host from v55, installs the cell, installs the kit (cosign-verified here first, then its manifest digest checked on the host; the cell checks every file again at start), makes the state disk, rewrites `CELL_ARGS`, runs `cell preflight` (the `microvm` row must be `ok`; `hub`, `cell-cert` and `egress-container` rows fail on a sealed host by design), runs the read-only checks of `kvm-security-suite.sh` (tools, XFS reflink, loop direct I/O, no machine traces left), unmounts the state disk and snapshots `kodus-cell-dev-$SHA-fc-v1`. The full suite itself (`fcregress`, needs Go and about an hour) is not run.
3. **Prove the snapshot is bootable and kept its disk** (another throwaway host, no snapshot): `BOAT_HOME=/tmp/kb scripts/runtime/dev-boat/build-cell-base.sh --backend firecracker --verify --from kodus-cell-dev-$SHA-fc-v1`. It mounts the state disk from the image and repeats the checks. If `/var/tmp/kodus-fc` is gone or the state image is empty, boat does not keep that part of the disk: stop and read "Roll back".
4. **Add the pool, `boat-dev` untouched**: `scripts/runtime/dev-boat-fc-pool.sh --cell-base kodus-cell-dev-$SHA-fc-v1 --org <the uuid boat-dev admits> --dry-run`, then without `--dry-run`. It applies one file (`runtime-fleet apply -f /certs/pools/boat-dev-fc.yaml`) and fails if `boat-dev`'s `spec_hash` changed. The pool has weight 50 (boat-dev: 100), labels `backend: microvm`, `isolation: microvm`, host class `boat-large-cell-fc`.
5. **Route one repository to it.** Placement has no per-environment choice. The worker asks `vm` isolation for the repositories named in `RUNTIME_MICROVM_REPOS` (`owner/repo`, comma-separated), and only a microVM cell satisfies `vm` (boat-dev's label is `sandboxed-container`). Every other claim asks nothing and stays on boat-dev (higher weight). Put `RUNTIME_MICROVM_REPOS=<owner>/<demo-app>` in `.env`, then recreate and restart the worker (it runs mounted code):
   ```
   docker compose -f docker-compose.dev.yml -f ~/fleet/compose.fleet.yml -f ~/fleet/compose.web-origin.yml --profile runtime --profile runtime-fleet up -d runtime-worker
   docker restart kodus_runtime_worker
   ```
   The setup of that repository asks `vm` too, so click **Set up** again in the UI (the old setup was baked on gVisor), wait for `active`, then comment `@kody runtime` on a PR of that repository.
6. **Look at the host and the cell.**
   ```
   docker exec db_postgres sh -c 'psql -U "$POSTGRES_USER" -d kodus_runtime -c "select host_id, state, provider_id, last_error from runtime.runtime_hosts where pool_id = '"'"'boat-dev-fc'"'"' order by created_at desc limit 5"'
   HOME=/tmp/kb boat exec --json <provider_id> -- sudo journalctl -u kodus-cell --no-pager -o cat | grep -E 'cell.start|microvm\.|claim.ready|claim.snapshot|machine.reset|egress'
   HOME=/tmp/kb boat exec --json <provider_id> -- sudo ss -lntu
   ```
   Look for: `cell.start` with `driver=microvm` and a `why` that ends `isolation backend firecracker: asked for` (the backend chosen); `claim.ready` with `bootMs` and `readyMs`; `claim.snapshot purpose=round durationMs=` (the round's memory snapshot, taken once at first ready; about 50 s for 4 GiB on gp3); `machine.reset snapshot=memory restoreMs=... durationMs=` (the reset). `microvm.template.unavailable` is normal here (the template lives on the setup's host; the Run's sides boot cold and take their own round). `microvm.template.restore_failed` is not. In `ss -lntu` there must be listeners on `10.212.255.1` (53, 80, 443): with none, the egress data plane does not serve microVMs, a boot that pulls from the network fails, and M0 is blocked on the installer, not on this change.
7. **Pass criteria.** The Run reaches a verdict that is correct for the PR (the demo app's known regression is found; a clean PR passes); both sides were placed in pool `boat-dev-fc` and no `boat-dev` host was made for it; `machine.reset snapshot=memory` shows `durationMs` near 0.2 s (AWS: 198, 220 and 235 ms), not a `compose_volumes` reset; `restoreMs` in the tens to low hundreds of ms.

### Roll back

- Stop sending work: remove `RUNTIME_MICROVM_REPOS` from `.env` and recreate the worker (step 5's commands). Claims go back to `boat-dev`.
- Stop the pool making hosts: `scripts/runtime/dev-boat-fc-pool.sh --cordon` (`--uncordon` resumes). A perRun pool with no Run costs nothing; the pool row and the snapshot can stay.
- Delete a stuck host: `HOME=/tmp/kb boat delete --yes <id>`.
- `boat-dev` and the v55 base were never changed. The base build never deletes a snapshot (saved quota is 20): delete the `-fc-` snapshots you no longer need by hand.
