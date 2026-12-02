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

Every Run on the dev pool waits about five minutes for a host made from the environment's template. To keep a ready host per environment, edit `scripts/runtime/dev-boat/boat-dev.yaml.tmpl`: replace its `perRun:` line with the commented one below it (`warm: { perEnvironment: 1, idleMinutes: 30, maxHosts: 2 }`), re-run the script (it applies the pool), and run the environment once so its template is built and its Run is seen. The next Run of that environment binds a warm host. Each waiting host bills $0.072 an hour for at most `idleMinutes`; boat's 12 starts a minute, 60 an hour and 200 a day are shared with Runs (the top-up leaves a reserve). Remove the line and re-apply to turn it off: waiting hosts are taken back within a minute. See `host-providers.md` 7.0.1.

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
- Then run `scripts/runtime/dev-boat-up.sh --cell-base <new name>` or bump `BOAT_CELL_BASE`.
