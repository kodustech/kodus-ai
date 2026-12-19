# Run the Runtime dev stack on a VM with agent37 hosts

> Status (checked against code 2026-12-04): implemented. `scripts/runtime/dev-up.sh` and its templates in `scripts/runtime/dev-agent37/` exist with the flags described (`--public-host`, `--org`, `--agent37-key-file`, `--image-store`, `--cell-base`, `--dry-run`, `--skip-llm-check`, `--fleet-dir`, `--no-billing`).

One command starts the whole dev stack on your own VM (Docker, Linux) and points its Runs at agent37 hosts. It replaces the hand-made `~/fleet` files. The previous provider (boat) was removed 2026-12-04; agent37 is the only image provider.

## Quickstart for a teammate

Each item is yours to get with your own accounts; nothing below is shared in the repo.

1. **agent37 access.** An agent37 account that holds the cell base template (`kodus-cell-dev` by default) and an API key. Pass it with `--agent37-key-file <path>` (a mode-600 file) or `AGENT37_API_KEY`. The key never reaches the command line, the log or the terminal.
2. **A VM.** Linux with Docker and this branch checked out (a runo VM works: `runo up --here`). Open TCP 3410 to the agent37 hosts (see "Manual steps"); the UI, API and webhooks use 3000, 3001 and 3332.
3. **An LLM with quota.** The dev OpenAI and OpenRouter keys are out of credit. Use the team's LiteLLM gateway (see "The LLM"); it is the only provider verified on 2026-12-01.
4. **A GitHub token for the test repository** (see "Connect a repository"). Dev cells run with `-dev` and download the code with it.
5. Run `scripts/runtime/dev-up.sh --public-host <ip-or-dns> --org <org-uuid>` (start with `--dry-run`), then follow "Connect a repository" and "Check it".

## You need

- A VM with Docker and this repo checked out, reachable on a public IP or DNS name (ports 3000, 3001, 3332 for the UI, API and webhooks) and, from the agent37 hosts, on TCP 3410 (the runtime hub).
- The agent37 API key, in `AGENT37_API_KEY` or in a mode-600 file passed with `--agent37-key-file`. Never `cat` `~/fleet/provider.env`: the script writes the key only to that mode-600 file (`RUNTIME_AGENT37_API_KEY`).
- A cell base: an agent37 template named `kodus-cell-...` (see "The cell base" and "Build a new cell base").
- A working LLM for the Runtime planner (see "The LLM").
- The org uuid your Runs belong to (optional: with one org in the dev DB the script picks it).

## Run it

```
scripts/runtime/dev-up.sh --public-host <ip-or-dns> [--org <uuid>[,<uuid>]] \
  [--agent37-key-file <path>] [--cell-base kodus-cell-<name>] [--image-store https://<registry> | --no-image-store] [--dry-run]
```

`--dry-run` shows the plan: it renders the files to a temp dir and prints every step, touching nothing and reading no key.

It does, in order:

1. Writes `~/fleet/provider.env` (mode 600, `RUNTIME_AGENT37_API_KEY`). The key is never printed.
2. Runs `scripts/runtime/dev-ca.sh` when `.runtime-certs/` is missing or was made for another host (the hub certificate carries the public host), and `scripts/runtime/dev-openbao.sh` when the OpenBao material is missing.
3. Renders `~/fleet/compose.fleet.yml` and `~/fleet/compose.web-origin.yml` (public URLs, `API_CLOUD_MODE=false`, `API_RUNTIME_DEV_ALLOW_PAT_DOWNLOAD=true`, the GitHub webhook URL) and `.runtime-certs/pools/agent37-dev.yaml` from `scripts/runtime/dev-agent37/*.tmpl`.
4. Checks the LLM settings (variable names only, no values are read or printed) and stops with a message when they are missing.
5. Starts the stack with the `runtime`, `runtime-fleet` and `runtime-secrets` profiles, then restarts `kodus_runtime_hub`, `kodus_runtime_worker` and `kodus_runtime_fleet`. They run ts-node from the mounted code and their compose definition does not change, so `up -d` alone leaves an old process running (an old worker once dead-lettered a setup as `invalid_command`). It waits for `runtime-hub listening` after the restart and sets the orgs' release track to `alpha`.
6. Runs `runtime-fleet apply` and checks the pool row (database `kodus_runtime`, schema `runtime`) is an agent37 pool with the cell base. Editing the pool file alone applies nothing.

Re-running is safe: it rewrites the files and applies the pool again.

### The pool

`agent37-dev` (`scripts/runtime/dev-agent37/agent37-dev.yaml.tmpl`) is a `perRun` pool: one agent37 VM per Run side, made from the cell base, class `agent37-4x32-cell` (`size: 4x32`, `diskGb: 100`, `region: us`, `ttlSeconds: 7200`, `deleteAfterSleepSeconds: 3600`). It admits the orgs you passed. Its `imageStore` comes from `--image-store`; a re-run with neither `--image-store` nor `--no-image-store` keeps the one the applied pool already has (read from `runtime.runtime_host_pools`), and the script warns after the apply when the pool has none. A pool without an image store grants no claim a build cache: builds neither import nor export it, every template and default-branch setup says "the build cache was not saved: the claim was granted no build cache" on its boot step, and PR builds start cold. The dev stack runs without one for now: the registry it used lived on the previous provider (boat, removed 2026-12-04), so its builds start cold until a registry is chosen. A second template, `agent37-pilot.yaml.tmpl` (pool `agent37-pilot`), is for a base built without `--dev` (`docs/runtime/pilot-runbook.md`).

agent37 bills per minute while a VM is awake, with no fee per start and no starts quota; the account limit is the total memory awake at once. A stopped or sleeping VM bills only its disk. agent37 never deletes a running VM by itself, so the dead-man is auto-sleep (idle timeout `ttlSeconds`; the fleet's `extend` touches the host's URL) followed by auto-delete `deleteAfterSleepSeconds` later.

The class carries agent37's outbound fence, `network.allow` (29 entries, plus the image store's host with `--image-store`): the hub (`--public-host`, lowercased), the egress resolver's upstream `1.1.1.1`, Docker Hub and its blob hosts, the repository download, the mirror's upstreams and every claim's base list. The template says why each entry is there; `agent37-pilot.yaml.tmpl` carries the same list. The fleet adds the recommended list and the environment's approvals when it makes a host, at most 100 in all. Not measured on agent37 yet: whether the fence matches names, SNI or addresses, which ports an entry opens, and which host Docker Hub's blob redirect lands on. `scripts/runtime/dev-agent37/network-check.sh` measures them on a host the pool made (its header shows how to run it through agent37 exec); with `EVIDENCE_HOST` set to the evidence bucket's host it also checks that opening that bucket did not open the rest of S3.

A template build's setup host waits for room in the account before it makes its VM (60 checks 30 s apart by default); past that the build ends `quota_exceeded`.

To change what the pool does (a bigger class, `network.allow`, a warm host), edit the template and re-run the script. Warm hosts are off in this pool.

## The cell base

`CELL_BASE` is one variable at the top of `dev-up.sh` (default `kodus-cell-dev`). Pass `--cell-base kodus-cell-<name>` to use another one, then re-run. It must be an agent37 template your account holds: a name it does not hold leaves the pool with hosts that never boot.

These dev bases start the cell with `-dev` (personal-token downloads), so the hub must accept dev cells: `RUNTIME_DEV_ALLOW_INSECURE_CELLS` defaults to `1` in `docker-compose.dev.yml`. Customer code runs only on the pilot base without `-dev` (`docs/runtime/pilot-runbook.md` sections 9 and 10).

### PR builds under runc

Use an organization-bound VM. For rootless [BuildKit with upstream OverlayFS](https://github.com/moby/buildkit/blob/master/docs/rootless.md), use Linux 5.11 or newer (Ubuntu also ships backports). This is the storage driver's baseline. The VM must allow nested user namespaces, with `CONFIG_USER_NS=y`, `user.max_user_namespaces` above zero and `kernel.unprivileged_userns_clone=1` where that switch exists. Check the kernel and sysctls on the running VM. A saved disk does not pin its kernel. Base setup logs these values without changing host policy.

The VM separates organizations. The rootless builder drops capabilities and each RUN has its own process namespace. Docker's seccomp, AppArmor and system path masks are disabled for the builder. Treat a VM compromise as exposure of the cell's identity, active claim secrets (including build secrets passed by environment), and any credentials on disk. Revoke the identity and grants and replace the VM.

The hub uses the enrolled binding at reservation and acquire. A cell cannot choose the organization through hello. Only a seeding setup gets a registry config in the builder (`cache_grant.go`). The hub scopes signed grants to repositories under the organization and environment. PR writes are limited to the PR SHA. Keep any separately configured static host credentials off these VMs. The builder's log is untrusted diagnostic text. `ReadBuilderLog` accepts a regular file without following links, keeps at most 1 MiB and counts warnings and errors for diagnostics.

## Build a new cell base

A cell (Go) fix reaches the pool only through a new template. `scripts/runtime/dev-agent37/build-cell-base.sh` builds one from this tree:

```bash
scripts/runtime/dev-agent37/build-cell-base.sh --name kodus-cell-dev --dev --dry-run
```

Drop `--dry-run` to run it. Flags: `--name` (a name used before gets its next revision), `--dev` (the cell runs with `-dev`; never for production), `--installer DIR` and `--installer-ref REF` (a `kodus-installer` checkout, default `../kodus-installer` at HEAD; a clean git archive of the ref is packed, never the working tree), `--disk-gb N` (the data disk, 20 to 100, default 100), `--keep` (keep the build VM), `--dry-run` (build and pack, create nothing). The agent37 key is read from `AGENT37_KEY_FILE` (default `~/.agent37/key`) through a file descriptor. It needs go, git, curl, python3, tar, rsync and sha256sum or shasum. `--pack-only DIR` (with `--version`) stops after the package and writes `pkg.tgz` and `pkg.env`, refusing a dirty tree; `--from-package DIR` starts from such a package and needs only curl, python3 and sha256sum or shasum; `--new-only` refuses a name agent37 already holds; `--expect-version V` (with `--from-package`) refuses a package of another version before any VM and, with `--new-only`, boots a name agent37 already holds (refused unless it is `ready`) and exits 3 when its cell is `V`. Every saved template is checked before the script succeeds: a throwaway VM boots from it (no `KODUS_ENROLL`, so it never enrolls) and its `cell -version` must be the package's.

For Kodus Cloud (QA and production) the base is not built on a laptop or a CI runner, so the agent37 key never leaves AWS. "Runtime: cell base image" (`.github/workflows/runtime-cell-base-image.yml`) packs the cell of a commit with `--pack-only` (inputs `environment` and `installer_commit`, a full commit SHA that must be on the installer's `main` or `kody-runtime/self-hosted`; its default is pinned in the workflow and moves only by a reviewed change, since `scripts/runtime/cell-host.sh` is not on the installer's main yet), builds `docker/runtime-cell-base` around the package and opens the kodus-infra PR that pins `cell_base_image`. After its apply, "Runtime: cell base build" (`.github/workflows/runtime-cell-base.yml`, inputs `environment` and a new `kodus-cell-<release>` name) starts the stack's one-off task, which runs this script with `--from-package --new-only` and the fleet's key from Secrets Manager. "Runtime: cell base release" (`.github/workflows/runtime-cell-base-release.yml`, by hand or on a published `X.Y.Z` release whose cell differs from the one the pools run, the commit named in kodus-infra's `cell_base_template`; every product release enters its gate, which runs in the GitHub environment `production-runtime` with no reviewer: a release whose pools run its cell asks nobody, and one with work to do asks once, in job "Approve the cell release" (environment `production`); a dispatch asks nobody) builds that image itself when the release's cell has none applied (calling "Runtime: cell base image", which opens the `cell_base_image` PR) and then ends red until the cell is on the pools; once the image is applied, a run by hand with input `commit` (or kodus-infra's post-apply) does the rest. The cell is what `build-cell-base.sh` packs: `apps/runtime-cell` and `scripts/runtime/dev-agent37/{build-cell-base,entrypoint,base-setup}.sh` (`CELL_PATHS` in the workflow). It refuses when the applied `cell_base_image` (read from kodus-infra's base branch, labels `io.kodus.runtime.cell.version` and `org.opencontainers.image.revision`) packs a cell that differs from the commit's, runs the build above with that version expected (a rerun boots the template agent37 already holds instead of failing), and only then opens the kodus-infra PR that sets `cell_base_template`. After that PR's apply, the fleet-apply task writes the pools (kodus-infra README, step 8). All of these run in the GitHub environment `qa`, `production` (a reviewer's approval: the image and build workflows run by hand, and the release's one approval) or `production-runtime` (no reviewer, `main` and `X.Y.Z` tags only: what the release workflow reads, builds and opens after its approval or on a dispatch; nothing live changes before an apply). Never `--dev` there. kodus-infra `stacks/aws/runtime-control-plane/README.md`, step 9, has the whole sequence. A pools template with no cell commit in its name (hand-made, `kodus-cell-2-2-24`) counts as a cell change: the next release builds the canonical `kodus-cell-a37-<cell commit>-i<installer>` once. A release step by step, with approvals, infra PRs and the deploy order: [pilot-runbook.md](pilot-runbook.md) section 11.

Steps it takes:

1. Builds `cell`, `egress`, `injector`, `observer`, `reaper` and `hostinit` for linux/amd64 from HEAD (release flags, version `dev-a37-<sha>`; `-dirty` when `apps/runtime-cell` or `scripts/runtime/dev-agent37` has changes).
2. Packs them with the installer's `scripts/runtime` and `runtime` directories, the builder image context (`apps/runtime-cell/builder-image`), `entrypoint.sh` and `base-setup.sh`.
3. Creates a build VM from `agent37-ubuntu` (type `vm`, 4 vCPU, 16 GB, the data disk size). It sleeps after an hour idle and is deleted an hour after that, so a build that died does not keep billing.
4. Pushes the package through a one-shot receiver on port 8090 and checks its sha256.
5. Runs `base-setup.sh` on the VM, in the background, and follows its log (several minutes: the builder image compiles BuildKit).
6. Snapshots the VM as the template and waits for it to be `ready`.
7. Deletes the build VM (unless `--keep`).

What `base-setup.sh` makes of the VM:

- The work dir `/root/kodus-cell` is an XFS (reflink) file system in a sparse file `/root/kodus-cell.xfs` on the data disk (70% of it, `WORKDISK_PCT`), because an overlay upper layer cannot sit on the root overlayfs or on the data disk's ext4. Docker's data root is on the data disk too.
- agent37 VMs have no systemd: `hostinit` (`apps/runtime-cell/cmd/hostinit`) runs the cell's units, and `systemctl` and `journalctl` are links to it.
- The cell is installed by the installer's `cell-host.sh` as a fleet host that enrolls at first boot, with the build state on the work dir (`-gvisor-build-state`, `-gvisor-build-state-views-dir`), the claims' containers and the template builds in runc (`-gvisor-workload-runtime runc`, `-gvisor-template-build-runtime runc`; the VM per Run is the wall, `proposal-host-boundaries.md`), `-docker-data-root`, and `-gvisor-cpus-max 8` (a claim that asks for more CPUs than the host has runs on the host's CPUs; memory is never stretched).
- It runs the cell's preflight with its own arguments (only the checks enrollment brings may fail: `cell-cert`, `machine-trust`, `observer-tls`, `policy-key`, `trust-roots`), then seals the base: no identity, token or local key stays on it. The snapshot keeps the whole data disk.

`entrypoint.sh` replaces the image's entrypoint (no desktop, `hostinit boot` started again if it dies, `dockerd` in the foreground). At every boot it mounts the XFS work dir (a host that cannot mount it starts no cell and the fleet replaces it), and writes the instance env `KODUS_ENROLL` (base64 JSON: hub URL, hub CA, token) to `/tmp/kodus-enroll.json` only while the host has no identity.

Then run `scripts/runtime/dev-up.sh --cell-base <new name>`.

## The LLM

The Runtime planner calls the product LLM gateway on `kodus-api`, which uses the org's BYOK model or, without one, the env model. With neither, the first Run dies with `AUTH_INVALID`. The script checks that `.env` / `.env.local` set `API_LLM_PROVIDER` and its key (`API_LLM_API_KEY`, or the provider's own key variable; `API_LLM_BASE_URL` for `*_compatible` providers). See `.env.example`.

- Dev LLM keys can be out of credit. The Runtime needs a provider that works, for example the team's LiteLLM gateway set up as the org's BYOK model in the UI.
- If the org has a working BYOK model and the env has none, pass `--skip-llm-check`.
- Verified on 2026-12-01: in the UI, **AI providers** → add an **OpenAI-compatible** provider with base URL `https://litellm.kodus.io/v1` and the LiteLLM dev key from the team vault, add the model **Deepseek V4.1 Flash** (`opencode_go/deepseek-v4.1-flash`), click **Test**, then in **Routing** make it the **Default model** and save. The `chatgpt/*` models of that gateway sit on a subscription with a weekly limit; when it is spent the Run ends with the provider-quota cause and the date it resets.

## Connect a repository

1. In the UI, connect GitHub with a personal access token that can read the test repository and write pull request comments (the stack sets `API_RUNTIME_DEV_ALLOW_PAT_DOWNLOAD=true`, so the cell downloads the code with it). A PAT cannot write check runs: the Run publishes its comment and skips the check.
2. **Kody Runtime** → create an environment with the repository, turn Runtime on for it, and click **Set up**. The setup reads `.kodus/workspace.yaml` (or `.kodus/workspace.runtime.yaml`) on the default branch, or writes one; it ends `active` (a first setup takes 10 to 40 minutes).
3. The environment's template builds after the setup (`select state from runtime.runtime_env_templates order by updated_at desc limit 1` in `kodus_runtime` shows `building`, then `ready`). You do not have to wait for it: a Run asked meanwhile waits for the template, within its own deadline, and its page says "waiting for the environment to be prepared". If the build ends `failed`, the Run ends `could_not_boot` with a blocker that says the environment's setup failed; fix the setup and run it again.
4. Comment `@kody runtime` on a pull request of that repository.

The worker and fleet restart with the stack (step 5 above), and the dev stack's `RUNTIME_RELEASE_VERSION` defaults to `development`. A shared or long-lived stack with Runs in flight needs a new `RUNTIME_RELEASE_VERSION` for this release (new durable steps: `uncovered:unreachable`, `template.build:<n>`, `clock.after_template`, `template.after`, `adopt:<n>`, `adopt.ended`, `extend:<n>`; `run-path.md` section 5), or it must be deployed with no Run in flight.

## Manual steps

- Port 3410 (the runtime hub) must be reachable from the agent37 hosts. The script never edits cloud firewalls. agent37 hosts are IPv4 only; open inbound TCP 3410 to the sources your team accepts. On runo VMs the shared security group cannot be edited: create a dedicated security group that opens only inbound TCP 3410 and attach it to the VM as an extra group.
- Set the environment's machine size in the UI. `medium` places the base and PR sides on separate hosts automatically; there is no need to shrink the recipe to 7 GB per side.
- Trigger a Run by commenting `@kody runtime` on a PR of a connected repo.
- With `--image-store`, the registry itself (certificate, `docs/runtime/shared-image-store.md`) is yours; the script only writes the hub's signing key and the pool block. Give it a host name, not an IP: a seeding setup's builder exports the build cache through the cell egress proxy, which refuses IP addresses, and the script refuses an IP. On a VM with only a public IP, a wildcard DNS name such as `store.<ip-with-dashes>.sslip.io` in front of the same registry works (2026-12-17, the dev stack's Caddy, with `tls { on_demand }` when a `*.` on-demand site already covers that name).

## Check it

```
docker logs kodus_runtime_hub 2>&1 | grep 'runtime-hub listening'
# Runtime tables are in the kodus_runtime database, not $POSTGRES_DB.
docker exec db_postgres sh -c 'psql -U "$POSTGRES_USER" -d kodus_runtime -c "select pool_id, provider, spec::text like '"'"'%<base>%'"'"' as has_base from runtime.runtime_host_pools"'
```
