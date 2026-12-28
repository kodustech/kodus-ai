# Kody Runtime knobs

> Status (checked against code, commit `aaa4dd643`, 2026-11-28; rows touched on 2026-11-29 checked against `HEAD` of `kody-runtime/pr`; variable names and the product-side rows checked on 2026-12-08 against `HEAD` of `sec/all`): every row names the file and line that defines it. Read only code and example/schema files; no value of any secret appears here.

Which switch changes which behavior, by process. Columns: where it is defined, type and default, the one thing it changes, who reads it, and whether a host **must set it** (the default disables or degrades a core path). Secrets are marked "secret, never log". The prefix says which service reads a variable: `RUNTIME_` the Runtime's own apps (hub, worker, fleet, edge, cell), `API_RUNTIME_` the product backend (kodus-api, the product worker, webhooks; the `API_` prefix of the repo). A setting both sides read is two variables, one per side, set to the same value; there is no fallback from one name to the other. Every name is declared in `.env.schema` (section "Kody Runtime"). Not covered: the recipe file keys (`libs/runtime/protocol/recipe.ts`), `cmd/kody-guest`, `cmd/kody-kit`, `cmd/release-sign` (build and in-machine tools, not operator knobs), test-only variables (`RUNTIME_IT_*`, `RUNTIME_CELL_*` of the fake cell, `KGR_*`).

## Defaults that bite

Silent degradations first (nothing refuses to start; a core path just gets worse), then the ones that fail fast.

| # | Default | What it does to you | Set |
|---|---|---|---|
| 1 | Cell `-gvisor-build-state` is **false** (`apps/runtime-cell/cmd/cell/config.go:406`) | No per-environment BuildKit state: PR builds do not read a copy of the default branch build state, so they import the exported cache (140-420 s per service on a 4-service monorepo, `docs/runtime/build-cache.md`) or build cold. This is the flag that cost days. Needs root; reflink FS (XFS, btrfs) or kernel overlay | `-gvisor-build-state` on every docker-gvisor host |
| 2 | Cell `-gvisor-build-state-views-dir` empty (`config.go:422`) | On a host whose work dir has no reflink and no overlay upper layer (a FUSE disk, or ext4 under an overlay root) the state cannot be read as a view. Observed on the previous provider (boat, removed 2026-12-04): a work dir under `/var/tmp` lost the build state and the exported cache with the template, so every Run on cell base v38 built cold (2026-11-29); on ext4 the state is read through the overlay, where `COPY . .` failed with `remove /app/.npmrc: operation not permitted` and every build fell back to the exported cache (`build.state.fallback`, 2026-11-29). The agent37 cell base puts the work dir on an XFS (reflink) file system in a sparse file `/root/kodus-cell.xfs` on the data disk, mounted at `/root/kodus-cell` at every boot, with the views dir under it (`scripts/runtime/dev-agent37/base-setup.sh`); the snapshot keeps the whole data disk. The cell writes each bake's images as `docker save` tarballs under `<workdir>/bake-catalog/images` and a host made from the template loads them in the background after the cell connects; a claim that pins a bake waits for that bake's images, bounded by `keptWaitBound`, else builds (unit-tested in Go, not proven on a Run) | on agent37 hosts: work dir on an XFS (reflink) file system on the data disk, views dir inside it |
| 3 | Cell `-gvisor-build-state-min-free-gb` 20, `-disk-min-free-gb` 5, `-disk-outer-path` empty (`config.go:423,417,419`) | Below the floor the cell evicts states, then exported caches, and PR builds go cold while environments still read active (2026-11-13 incident, `build-cache.md`). With a sparse-file volume the inner disk shows room while the outer is full | size the disk to the floors; set `-disk-outer-path` when the volume is a sparse file |
| 4 | Pool has no `imageStore` block, or hub has no `RUNTIME_IMAGE_STORE_SIGNING_KEY` (`libs/runtime/fleet/pool.ts:112`, `apps/runtime/src/shared/config.ts`) | The hub mints no registry grant: claims build as before, with no shared PR image or registry build cache across hosts | `imageStore` in the pool YAML and the signing key file on the hub |
| 5 | Pool class `agent37.base` absent (`pool.ts`) | A Run host whose environment has no template has no cell base to start from | `agent37.base: kodus-cell-<name>` on every agent37 pool |
| 6 | Cell `-cell-ca-cert` empty (`cmd/cell/trust.go:25`) | Machines do not trust the injector: an org secret HTTPS call and every TLS-inspected host of the recommended list (`-egress-recommended` is on) fail verification | path of the injector CA certificate (never the key) |
| 7 | Egress `-upstream-dns` and resolver `-upstream` default to the AWS VPC resolver (:53) (`cmd/egress/plane.go:32`, `cmd/resolver/main.go:122`) | That address is the AWS VPC resolver; on a host outside AWS names do not resolve and claims have no way out (not tested here: derived from the address) | the host resolver, or `resolv.conf` |
| 8 | Cell `-gvisor-mirror-*`, `-egress-allow`, egress `-mirror-listen` and `-mirror-cache-dir` empty | Builds go to npm, PyPI, Docker Hub and Go proxy directly through the allowlist: slower, rate limited, no blob cache | run the egress mirror and point the cell at it |
| 9 | Cell `-gvisor-mem-limit` empty = 4g, `-gvisor-max-builds` 0 = half the CPUs (`config.go:429,442`); with `-gvisor-claim-limits off` a claim's parallel builds split its memory as hard per-builder limits, at least 4 GB each (`build_lanes.go` `minSplitBuilderMB`) | Large Go or JS builds hit the 4g default; build concurrency halves on small hosts; a claim under 8 GB builds its services one at a time, and an 8 GB claim two at a time at 4 GB each (a bundler that needs more fails as `resources` / `build_out_of_memory`, after one more try alone with the claim's memory) | set per host class; a larger machine size for a heavy monorepo build |
| 10 | Cell `-gvisor-sandbox-image` empty, `-sandbox-pool` 0, `-gvisor-browser-image` empty, `-preview` false, `-gvisor-claim-limits` off | No code sandboxes (custom agents, sandbox claims), browser probes refused with `browser_unavailable`, no previews, no aggregate CPU/memory cgroup between tenants | set what the host class is meant to serve |
| 11 | Worker `RUNTIME_LLM_GATEWAY_URL` unset (`config.ts`) | Recorded responses instead of a real LLM; `RUNTIME_PLANNER_HOST=worker` refuses to start without it | the product gateway URL |
| 12 | `RUNTIME_ORG_CONCURRENCY` 32, `RUNTIME_GLOBAL_CONCURRENCY` 128, `RUNTIME_WORKER_CONCURRENCY` min(10, global), `RUNTIME_QUEUE_TIMEOUT_MS` 2 h | One replica runs at most 10 Runs (and 10 setups, 10 suites) at once; past that they queue and end `timed_out` after 2 h | add replicas, or raise with the PG pool |
| 13 | `RUNTIME_ISOLATION_MINIMUM` is `kernel` in the production image | A cell or pool below kernel isolation (local-docker, fake) is never placed; claims wait and end `no_capacity` | keep it; make pools satisfy it (`labels.isolation`) |
| 14 | API `API_RUNTIME_DATABASE_READ_URL` unset (`libs/runtime/api/infrastructure/runtime-api.config.ts:113`) | Cell reader answers 503 and the egress reader reads nothing | the read-only Runtime Postgres URL |
| 15 | `API_RUNTIME_RUN_TOKEN_SECRET` unset and `API_RUNTIME_ENABLED` unset (`libs/runtime-publish/runtime-feature.ts:10`) | The product runs no Runtime at all: no consumers, no outbox rows, no Run can be enqueued | set the secret (or `API_RUNTIME_ENABLED=true`) |
| 16 | `API_RUNTIME_PUSH_SETUP_DAILY_LIMIT` 12, `RUNTIME_FLEET_TEMPLATE_MAX_AGE_DAYS` 14, `..._MAX_MAIN_COMMITS` 100 | Templates are rebuilt at most 12 times per environment per UTC day and past 14 days or 100 main commits behind; busier repos get stale templates and PR builds over a stale cache | tune per repo activity |
| 17 | `API_RUNTIME_WEBHOOK_RECONCILER_ENABLED` unset (off) | A lost PR webhook stays lost | `true` |
| 18 | `RUNTIME_EVIDENCE_STORE` `file` | Evidence lives on one worker volume; a second worker replica cannot serve it | `s3` with `RUNTIME_EVIDENCE_S3_*` when workers > 1 (and `API_RUNTIME_EVIDENCE_STORE=s3` with `API_RUNTIME_EVIDENCE_S3_*` on the API) |
| 19 | `OTEL_EXPORTER_OTLP_ENDPOINT` unset (control plane and cell), cell `-metrics-addr` loopback | No traces leave the process; cell metrics not scrapeable off-host | set both |
| 20 | `RUNTIME_FLEET_ALLOWED_CNS` empty, `RUNTIME_AGENT37_API_KEY` unset | Fleet routes refuse everyone; no agent37 pool is scalable | set on hub and fleet |
| 21 | `RUNTIME_FLEET_HOST_ALLOW` empty (`apps/runtime/src/shared/config.ts:platformHostsOf`) | An agent37 pool with `network.allow` blocks the S3 evidence bucket unless its own list names it: every cell upload fails as `request failed` (`evidence.upload.failed` in the host journal, a `fleet.host_log` line), and Runs pass with no video, screenshots or trace | The bucket's host, `<bucket>.s3.<region>.amazonaws.com`, on the fleet task |

Fail fast (refused at start, so loud): cell `-driver`, `-gvisor-holder-image`, `-observer http` plus `-gvisor-observer-image` on docker-gvisor (`cmd/cell/drivers.go:gateDockerGVisor`), `-local-ca` with `-egress-control` outside `-dev`, tags instead of digests for image flags outside `-dev`, `-gvisor-toollayer` without `-gvisor-sandbox-image`, `-browser-explore` without `-gvisor-browser-image`; control plane `RUNTIME_SECRET_SEAL_KEY`, `RUNTIME_RELEASE_VERSION`, `RUNTIME_EXECUTOR_ID`, `RUNTIME_FLEET_INSTALLATION`, `RUNTIME_FLEET_HUB_PUBLIC_URL`, the TLS set and dev-only switches in the production image (`shared/config.ts:assertSafeForProduction`).

Rollout order: the report in `RuntimePublishRequested` is a strict schema the product worker (`apps/worker`, `libs/runtime-publish`) validates, so a consumer that predates a new report field or enum value (`budgetCause`, `timeoutCause`, `approval_expired`) refuses the message as `invalid_message` and publishes nothing. Deploy `apps/worker` before or with the Runtime worker that emits it (`pilot-runbook.md` section 8).

## Cell (`apps/runtime-cell`)

### `cell` agent flags (`apps/runtime-cell/cmd/cell`)

Read by the cell agent. Every flag can also be set in the `-config` file (JSON, or YAML by extension) under its flag name without the dash; flags override the file (`config.go:77-160`; `-config` and `-dev-insecure-local-docker` are flag-only). Env fallbacks: `KODUS_CELL_CONFIG`, `KODUS_HUB_URL`, `KODUS_CELL_ID`, `KODUS_CELL_MAX_CLAIM_STEPS` (when `-max-claim-steps` is not given). Flags owned by one driver are refused under another (`drivers.go:flagOwners`). 112 flags.

| Flag | Where | Type / default | Effect | Must set? |
|---|---|---|---|---|
| `-gvisor-claim-limits` | `cmd/cell/config.go` | string `off` | off \| required: aggregate container CPU/memory/host-task enforcement (Linux cgroup v2 only); with `off` each service gets a fixed share of the claim (`compose/sandbox/memplan.go`), with `required` one cgroup ceiling bounds them together (`up.go` `MemShared: parent == ""`). `required` needs: rootful Docker on cgroup v2 whose cgroup driver is the `-gvisor-claim-limit-backend`; runsc registered with `--oci-seccomp` (and `--systemd-cgroup` for systemd); for systemd, an active top-level slice `kodus<first 12 hex of sha256(cell id)>.slice` (`claimlimits.RootSliceName`) with `Description=Kodus Runtime claim root <cell id>`, no `Delegate=`, no processes, named in `-gvisor-claim-root-slice` (it may carry its own `MemoryMax=` as the claims' aggregate ceiling; it is not under `kodus-cell.slice`); for cgroupfs, an operator-delegated empty root in `-gvisor-claim-cgroup-root`. The default stays `off`: the fleet's hosts (hostinit, no systemd) and the dev cells have none of this, and a cell with `required` and no setup refuses to start. An installer that does the setup should pass `required` with the systemd backend | if multi-tenant (off: no aggregate CPU/memory cgroup) |
| `-gvisor-claim-limit-backend` | `cmd/cell/config.go:369` | string `cgroupfs` | cgroupfs \| systemd: explicit aggregate resource controller backend | no |
| `-gvisor-claim-root-slice` | `cmd/cell/config.go:370` | string `(empty)` | explicit active owned per-cell root slice for systemd backend | no |
| `-gvisor-claim-cgroup-root` | `cmd/cell/config.go:371` | string `(empty)` | exclusive predelegated cgroup v2 root on the Docker host | no |
| `-max-claim-steps` | `cmd/cell/config.go:372` | int `4` | maximum active exec, probe and reset steps per claim (1..64) | no |
| `-config` | `cmd/cell/config.go:373` | string `env KODUS_CELL_CONFIG` | config file (JSON, or YAML by extension) | no |
| `-hub-url` | `cmd/cell/config.go:374` | string `env KODUS_HUB_URL` | hub WebSocket URL, wss://runtime-hub/v1/cell | yes |
| `-cell-id` | `cmd/cell/config.go:375` | string `env KODUS_CELL_ID` | cell id (default: the certificate CN) | no (cert CN) |
| `-cert` | `cmd/cell/config.go:376` | string `/etc/kodus/cell/cert.pem` | cell client certificate | no |
| `-key` | `cmd/cell/config.go:377` | string `/etc/kodus/cell/key.pem` | cell client key | no |
| `-ca` | `cmd/cell/config.go:378` | string `/etc/kodus/cell/ca.pem` | CA of the hub's server certificate (cell register copies the -ca it was given here) | no |
| `-owner` | `cmd/cell/config.go:379` | string `(empty)` | kodus \| customer, as the hub registered the cell | no |
| `-local-ca` | `cmd/cell/config.go:380` | string `(empty)` | the cell-local CA that signs the egress, resolver and injector control certificates: the agent verifies them with it only, and the hub with -ca only (they may share no key) | yes (required with -egress-control outside -dev) |
| `-issuer` | `cmd/cell/config.go:381` | string `(empty)` | CA that signed the cell certificate, every renewal must chain to it (default issuer.pem next to -cert) | no |
| `-driver` | `cmd/cell/config.go:382` | string `(empty)` | docker-gvisor \| auto (docker-gvisor) \| local-docker (dev only, no isolation) \| fake (dev only, no isolation) | yes (refused when empty) |
| `-regions` | `cmd/cell/config.go:383` | string `(empty)` | comma-separated regions | no |
| `-workdir` | `cmd/cell/config.go:384` | string `/var/lib/kodus-cell` | scratch directory for tarballs | no |
| `-hub-source-cache-mb` | `cmd/cell/config.go:398` | int `4096` | the host's cache of hub archives (`repoSource: 'hub'`) under `<workdir>/hub-source-cache`, keyed by the SHA-256 the hub sent: a commit several claims check out leaves the hub (AWS egress) once per host; every hit is hashed again, least recently used first past the cap, an archive past the cap is not kept; 0: no cache; refused below 0 or above 1048576 (log `source.cache.fetch`, `outcome` hit/miss/bypass/failed, `hubBytes`) | no (count it in the work disk's size) |
| `-state-dir` | `cmd/cell/config.go:385` | string `(empty)` | driver state (default <workdir>/state) | no |
| `-git-api` | `cmd/cell/config.go:386` | string `https://api.github.com` | Git API base for tarballs and token revocation | no |
| `-observer` | `cmd/cell/config.go:387` | string `inprocess` | inprocess (fake and local-docker only) \| http | yes (docker-gvisor refuses inprocess) |
| `-observer-cert` | `cmd/cell/config.go:388` | string `/etc/kodus/cell/observer-client-cert.pem` | client certificate for observers | no |
| `-observer-key` | `cmd/cell/config.go:389` | string `/etc/kodus/cell/observer-client-key.pem` | client key for observers | no |
| `-observer-ca` | `cmd/cell/config.go:390` | string `/etc/kodus/cell/observer-ca.pem` | CA of observer certificates | no |
| `-observer-server-name` | `cmd/cell/config.go:391` | string `(empty)` | name in the observers' certificate (docker-gvisor: kodus-observer) | yes on docker-gvisor (kodus-observer) |
| `-egress-control` | `cmd/cell/config.go:392` | string `(empty)` | control URLs of the policy enforcers, by name: egress=https://h:9443,resolver=https://h:9444,injector=https://h:9445 | yes |
| `-gvisor-holder-image` | `cmd/cell/config.go:393` | string `(empty)` | the holder image, by digest | yes (refused when empty) |
| `-isolation-backend` | `cmd/cell/config.go:394` | string `auto` | auto (firecracker if /dev/kvm opens and a kit is given, else gvisor) \| gvisor \| firecracker (cell refuses to start without KVM or the verified kit) | no (auto) |
| `-host-policy` | `cmd/cell/config.go:395` | string `auto` | shared (refuses a host with SMT, KSM or swap on, or an unmitigated CPU vulnerability) \| dedicated (starts and reports them) \| auto (shared on firecracker, dedicated on docker-gvisor) | no (auto) |
| `-gvisor-builder-image` | `cmd/cell/config.go:399` | string `cell builder, pinned digest` | rootless BuildKit by digest that builds a project's build sections under the selected runtime (default: the cell's own builder-image/); empty: a project that builds is refused | no (pinned default; empty refuses builds) |
| `-gvisor-template-build-runtime` | `cmd/cell/config.go` | `""` or `runc`, `""` | `runc` runs a project's build sections outside gVisor (rootless BuildKit with Docker's AppArmor profile off, user namespace and cap drops kept), only on a Kodus fleet host bound to `template:<org>/<env>`: main's code of one org on that org's host alone. Other hosts ignore this flag. The builder inherits the workload runtime instead. A PR can use runc only with an enrolled organization binding (see [VM requirements](dev-agent37.md#pr-builds-under-runc)). gVisor cost a build 1.8x to 3.2x, layer-heavy steps 4x to 7x (`host-providers.md` 13.1); the runc builder was 1.7x faster on a small build (2026-12-02) | the dev cell base only (`base-setup.sh`), until a template build is measured |
| `-gvisor-workload-runtime` | `cmd/cell/config.go` | `""` or `runc`, `""` | `runc` runs the claim's workload containers (the project's compose services) outside gVisor. Only on a Kodus fleet host bound to one org's key (`run:`, `template:`, `setup:` or `suite:`; the VM is that org's alone): on any other host the cell refuses to start with it. The holder, observer, registry, browser and copy helpers stay under gVisor, so runsc is still required. Reason: under gVisor the customer's Node services loaded 13 to 17 times slower, about 60 to 80 s per functions codebase against about 5 s natively (`proposal-host-boundaries.md` item 3). The cell logs `workload.runtime` at start with the runtime in force | the dev cell base only (`base-setup.sh`) |
| `-gvisor-builder-trust` | `cmd/cell/config.go:400` | bool `false` | the builder image is a build of builder-image/ under another digest (a local build of a new patch), so its RUN steps trust the cell CA | no |
| `-gvisor-mirror-npm` | `cmd/cell/config.go:401` | string `(empty)` | npm_config_registry every build gets as a build argument, the cell's read-only npm mirror (http://mirror.cell.internal:8080/npm/) | if egress runs a mirror |
| `-gvisor-mirror-pypi` | `cmd/cell/config.go:402` | string `(empty)` | PIP_INDEX_URL every build gets as a build argument, the cell's read-only PyPI mirror (http://mirror.cell.internal:8080/pypi/simple/) | if egress runs a mirror |
| `-gvisor-mirror-artifacts` | `cmd/cell/config.go:403` | string `(empty)` | root of the mirror's read-only artifacts; builds get PRISMA_ENGINES_MIRROR, MONGOMS_DOWNLOAD_MIRROR, FIREBASE_EMULATORS_MIRROR under it | if egress runs a mirror |
| `-gvisor-mirror-goproxy` | `cmd/cell/config.go:404` | string `(empty)` | GOPROXY every build gets as a build argument, the cell's registry mirror (http://mirror.cell.internal:8080/go,off) | if egress runs a mirror |
| `-gvisor-mirror-registry` | `cmd/cell/config.go:405` | string `(empty)` | registry mirror (host:port) every build pulls docker.io images through | if egress runs a mirror |
| `-gvisor-build-state` | `cmd/cell/config.go:406` | bool `false` | keeps BuildKit's state per environment: the default branch's setup writes it, every other build reads a throwaway copy. Off: no state, so PR builds import the exported cache (140-420 s per service on a 4-service monorepo) or build cold. Needs root; reflink FS (XFS, btrfs) or kernel overlay | YES (off: PR builds lose the build state) |
| `-gvisor-builder-uid` | `cmd/cell/config.go:407` | int `0` | the builder's uid on the host, owner of the directories it writes | if Docker remaps user namespaces |
| `-gvisor-builder-gid` | `cmd/cell/config.go:408` | int `0` | the builder's gid on the host (see -gvisor-builder-uid) | if Docker remaps user namespaces |
| `-gvisor-max-image-gb` | `cmd/cell/config.go:409` | int `32` | the most one build may leave for the cell to load, its image tarball included | no |
| `-gvisor-image-transfer` | `cmd/cell/config.go:410` | string `registry` | registry (BuildKit pushes to a per-build registry, Docker pulls changed layers by digest; falls back to tarball when the env registry was never seeded) \| tarball (whole image, every build) | no (registry) |
| `-gvisor-registry-image` | `cmd/cell/config.go:411` | string `registry:3, pinned digest` | the distribution registry image (by digest) a -gvisor-image-transfer registry build pushes to | no (pinned default) |
| `-gvisor-registry-keep-gb` | `cmd/cell/config.go:412` | int `40` | the most an environment's registry storage keeps (registry transfer); each setup's first seeding build also starts the seed over, so it holds one setup's images (`renewSeed`, `registry/registry.go`) | no |
| `-gvisor-container-disk` | `cmd/cell/config.go:413` | string `(empty)` | cap each holder, builder and compose service writable layer (docker --storage-opt size=); only overlay2 on XFS pquota, btrfs, zfs take it; empty: no cap | no |
| `-gvisor-service-log-max-size` | `cmd/cell/config.go:414` | string `10m` | max size of one compose service log file (local log driver, forced on every service) | no |
| `-gvisor-service-log-max-file` | `cmd/cell/config.go:415` | int `3` | how many log files a compose service keeps (the local log driver's max-file) | no |
| `-docker-data-root` | `cmd/cell/config.go:416` | string `/var/lib/docker` | Docker's data root (daemon.json data-root), whose free space the disk watchdog reads | no |
| `-disk-warm` | `cmd/cell/config.go` | bool `true` | on a fleet host, the setup a template is saved from records which disk blocks its app's boot reads, and a host made from it reads them first, in parallel (`internal/diskwarm`), after the archive of the code the template carries (`RepoCache.ReadAhead`): a restored disk answers small first reads in up to 170 ms | no |
| `-disk-min-free-gb` | `cmd/cell/config.go:417` | int `5` | below this free space in -docker-data-root the cell stops claims (resources/cell_disk_full); below twice it no workload is created, and a running build first gets disk back, fstrim of the work file, then the disk reclaim and fstrim again while still short, and runs on meanwhile (at most 3 min, `buildDiskReclaimGrace`, `relieveBuildDisk` in `diskfloor.go`); it stops once that ended with the disk still under twice the floor, or at once under 1.5 floors; 0: no watchdog | tune (5) |
| `-disk-per-run-free-gb` | `cmd/cell/config.go:418` | int `0` | extra room one more Run needs above -disk-min-free-gb before a workload is created; 0: one floor, so twice the floor in all | no |
| `-gvisor-prune-host-build-cache` | `cmd/cell/config.go` | bool `false` | the disk watchdog's build-cache rung also runs `docker builder prune` on the host daemon; the cell never builds with it, so on a shared host that cache is the customer's (`dockergvisor/diskfloor.go` `PruneBuildCache`) | only on a host the cell has to itself |
| `-disk-outer-path` | `cmd/cell/config.go:419` | string `(empty)` | a path on the OUTER filesystem, the one that holds the sparse file of the build-state volume | if the build-state volume is a sparse file |
| `-disk-ready-grace` | `cmd/cell/config.go:420` | duration `2m` | a claim that turned ready this recently is never the watchdog's victim, unless nothing else is left (logged as an alarm with the reason) | no |
| `-gvisor-build-state-keep` | `cmd/cell/config.go:436` | string `20GB` | the most a setup's build leaves of one environment's state, longest unused first (`dockercli/builder_prune.go`), and BuildKit's own GC cap (written as its `maxUsedSpace`; `gckeepstorage` is a floor since BuildKit 0.17 and left the state without a cap, about 3 GB more per template generation). A Node monorepo's state reached 22 GB, above 20, so the GC may drop layers a PR build then runs again; the agent37 base sets `25GB` (`base-setup.sh` `BUILD_STATE_KEEP`), what fits its 100 GB disk | tune (above the largest state, within the disk) |
| `-gvisor-build-state-views-dir` | `cmd/cell/config.go:422` | string `(empty)` | where each build's throwaway view of an environment's state goes (its overlay's upper, work and merged directories), on a disk that takes an overlay's upper layer | if work dir is on a FUSE disk or an overlay root |
| `-gvisor-build-state-min-free-gb` | `cmd/cell/config.go:423` | int `20` | below this much free disk, the environment states cheapest to keep (rebuild time, last use) are removed, then exported build caches | tune (20: below it states are evicted) |
| `-gvisor-build-cache-remote` | `cmd/cell/config.go:424` | string `(empty)` | local override, not needed when the pool has an image store: there the default branch's seeding setup exports its build cache to the grant's cache repository, and for any other build (a pull request's included) the cell pulls it with the claim's grant, checks each blob's digest and hands the builder a local, read-only import, so the builder never holds the store credential. With this flag set: an OCI registry off the cell where the default branch's setup pushes its build cache, tried before the grant; empty: no store besides the image store's grant, else the cache lives on the cell only | if no pool image store and no build state |
| `-gvisor-bake-share` | `cmd/cell/config.go:425` | string `(empty)` | the org's OCI registry of baked images, http(s)://host[:port]/<prefix> (plain HTTP only on loopback): each bake's images are pushed there and a claim on any cell of the org pulls one by the... | if the org has more than one cell |
| `-gvisor-bake-share-pull` | `cmd/cell/config.go:426` | string `(empty)` | where pulls of shared baked images go instead of -gvisor-bake-share, the same URL form | no |
| `-gvisor-bake-share-auth-file` | `cmd/cell/config.go:427` | string `(empty)` | a file holding user:password for -gvisor-bake-share and -gvisor-bake-share-pull | no |
| `-gvisor-build-cache-remote-auth-file` | `cmd/cell/config.go:428` | string `(empty)` | a file holding user:password for -gvisor-build-cache-remote | no |
| `-gvisor-mem-limit` | `cmd/cell/config.go:429` | string `(empty)` | the memory limit of every service and build whose claim asks no size, as docker takes it | tune (empty = 4g; large builds OOM) |
| `-gvisor-mem-max` | `cmd/cell/config.go:430` | string `(empty)` | the most memory one claim may ask for its builds and services (an environment's machine size), as docker takes it (empty: the memory the host lets the cell commit, MemTotal less... | tune |
| `-gvisor-golden-data` | `cmd/cell/config.go:431` | bool `true` | a round reset gives postgres a copy of the machine's first-boot data instead of a new initdb and seed, where nothing of the app ran before it (false: recreate every round) | no |
| `-gvisor-warm-fork-reset` | `cmd/cell/config.go:432` | bool `false` | while a Run's round runs, boot a second copy of its compose project (a warm spare: the machine's images, the bake's and golden data) beside it, so the next reset swaps it in instead of... | no (opt-in) |
| `-gvisor-toollayer` | `cmd/cell/config.go:433` | bool `false` | keep tool layers: a custom agent's CLI is built once per org in a clean builder sandbox (no PR code, no secret, one registry host) and mounted read-only at /opt/kcli/<id> into that org's... | no (opt-in) |
| `-gvisor-toollayer-max-mb` | `cmd/cell/config.go:434` | int `256` | docker-gvisor with -gvisor-toollayer: the most one layer may hold, in MB | no |
| `-gvisor-toollayer-org-gb` | `cmd/cell/config.go:435` | int `2` | docker-gvisor with -gvisor-toollayer: the most one org's layers may hold on the cell, in GB (the least recently mounted goes first) | no |
| `-gvisor-toollayer-budget-gb` | `cmd/cell/config.go:436` | int `20` | docker-gvisor with -gvisor-toollayer: the most every org's layers may hold on the cell, in GB | no |
| `-gvisor-health-start-interval` | `cmd/cell/config.go:437` | duration `0` | how often a starting service's healthcheck runs until it first passes, on every boot and round reset | no |
| `-gvisor-mem-ready` | `cmd/cell/config.go:438` | string `(empty)` | docker-gvisor under -gvisor-claim-limits: the least ceiling a ready claim keeps once its ceiling settles, as docker takes it (2g when empty, never above the claim's own memory); a Run that asked a size above the default is never settled under the size it asked; a suite shard is never settled; the ceiling is never raised again (`agent/memory.go` `countReady`, `claimlimits/resize.go` has `Lower` only) | no |
| `-memory-admission` | `cmd/cell/config.go:439` | bool `true` | take a claim only when its memory fits what the cell may commit | no (on) |
| `-memory-reserve-mb` | `cmd/cell/config.go` | int `-1` | memory the admission leaves to the host, in MB, from the host's MemTotal; -1 (default): what the host already uses when the cell starts (MemTotal less MemAvailable, less what the cell's own claim containers use, which a restarted cell readopts and admission counts at their size) plus 1024 MB, logged as `memory.admission` with `reserveFrom`, so a host shared with other services keeps their memory (`cmd/cell/memory.go`); the fleet base sets 1024, the figure the hub's placement assumes | on a shared host, if its services grow after the cell starts |
| `-memory-allocatable-mb` | `cmd/cell/config.go` | int `0` | memory the cell may commit to claims, in MB; overrides `-memory-reserve-mb` | no |
| `-gvisor-max-builds` | `cmd/cell/config.go:442` | int `0` | how many image builds the cell runs at once, whichever claims they are for (each builder takes its claim's CPUs, 2 by default) | tune (0 = half the CPUs) |
| `-gvisor-claim-builds` | `cmd/cell/config.go:443` | int `0` | how many of one claim's image builds run at once, at most 4 (0: 4), and no more than the claim's memory holds: with `-gvisor-claim-limits off` each builder gets an equal part as its own `--memory`, never under 4 GB (`minSplitBuilderMB`, `build_lanes.go`; an 8 GB claim builds two at once, a 4 GB claim one at a time); with `required` each builder may use the claim's memory and the claim's cgroup bounds them together (2 GB blocks, `minBuilderMB`) | no |
| `-gvisor-cpus-max` | `cmd/cell/config.go:444` | int `0` | the most CPUs one claim may ask for its builds and services (0: the host's CPU count, never below the default 2) | no |
| `-gvisor-helper-image` | `cmd/cell/config.go:445` | string `(empty)` | image with sh and cp that copies a bake's data volumes under gVisor, pinned by digest | no |
| `-gvisor-observer-image` | `cmd/cell/config.go:446` | string `(empty)` | the observer image (cmd/observer at /observer), by digest | yes with -observer http |
| `-preview` | `cmd/cell/config.go:447` | bool `false` | serve preview URLs: name the preview feature, dial the preview edge with the cell's certificate when the hub asks, and pass a preview claim's streams to its observer (the edge's tunnel... | if previews are served |
| `-exercised-lines` | `cmd/cell/config.go:448` | bool `true` | count which of a PR's changed lines its Node services ran (claim.exercised): a Run's Node services get NODE_V8_COVERAGE and a SIGUSR2 flush preload on docker-gvisor, writing a tmpfs the... | no |
| `-browser-explore` | `cmd/cell/config.go:449` | bool `false` | enable local agent-browser exploration with a compatible pinned browser image | if browser exploration is wanted |
| `-gvisor-browser-image` | `cmd/cell/config.go:450` | string `(empty)` | the browser runner image (apps/runtime-cell/browser-runner), by digest | if browser probes are wanted (empty: browser_unavailable) |
| `-gvisor-observer-tls-dir` | `cmd/cell/config.go:451` | string `/etc/kodus/cell/observer-server` | cert.pem and key.pem of the observers (for -observer-server-name) and ca.pem, the CA of -observer-cert | no |
| `-gvisor-egress-container` | `cmd/cell/config.go:452` | string `(empty)` | the egress container (proxy and resolver) that joins every claim network | yes (without it a claim has no way out) |
| `-policy-key` | `cmd/cell/config.go:453` | string `/etc/kodus/cell/policy.key.pem` | ed25519 key that signs egress policies | yes (key must exist; signs egress policies) |
| `-egress-allow` | `cmd/cell/config.go:454` | string `(empty)` | comma-separated hosts every VM may reach (mirror) | if egress runs a mirror |
| `-egress-build-passthrough` | `cmd/cell/config.go:455` | string `(empty)` | comma-separated hosts an image build may reach uninspected over TLS, on top of the recommended list's read-only CDNs and the owners' full-access approvals: the operator's own decision | no (operator decision) |
| `-egress-recommended` | `cmd/cell/config.go:456` | bool `true` | apply the Kodus recommended egress list to every claim of an org that keeps it on (inspected tier; TLS needs -cell-ca-cert) | no (needs -cell-ca-cert, egress/resolver/injector of this release) |
| `-auto-renew` | `cmd/cell/config.go:457` | bool `true` | renew the client certificate over mTLS (POST /cells/renew) when a third of its validity is left | no |
| `-dev` | `cmd/cell/config.go:458` | bool `false` | local development: allow extraction without a network namespace, the fake driver, and a personal access token as the download token (kept, not revoked) | never in production |
| `-metrics-addr` | `cmd/cell/config.go:461` | string `loopback:9466` | address of /metrics (Prometheus text format) | if scraped off-host (default loopback) |
| `-dev-insecure-local-docker` | `cmd/cell/config.go:462` | bool `false` | allow the local-docker driver | never in production |
| `-gvisor-sandbox-image` | `cmd/cell/sandbox.go:25` | string `(empty)` | the code sandbox's tool image, by digest, with the guest agent at /usr/local/bin/kody-guest | if the cell serves sandboxes / custom agents (empty: none run) |
| `-sandbox-pool` | `cmd/cell/sandbox.go:26` | int `0` | how many blank code sandboxes the cell keeps ready (each taken by one claim and destroyed on its release) | tune (0: no warm sandboxes) |
| `-sandbox-memory-mb` | `cmd/cell/sandbox.go:27` | int `2048` | the memory (MB) of a code sandbox that asks no size, and of every blank one | no |
| `-sandbox-guest-trace` | `cmd/cell/sandbox.go:28` | bool `false` | send each sandbox op's traceparent to the guest agent | no |
| `-sandbox-cpus` | `cmd/cell/sandbox.go:29` | int `2` | the CPUs of a code sandbox that asks no size, and of every blank one | no |
| `-cell-ca-cert` | `cmd/cell/trust.go:25` | string `(empty)` | the injector's cell CA certificate (its -cell-ca-cert, never the key): mounted, with the public roots, into every machine of a claim with org secrets (and of every claim when... | yes (secret HTTPS and TLS-inspected recommended list fail without it) |
| `-machine-roots` | `cmd/cell/trust.go:26` | string `(empty)` | the public roots (PEM) bundled with -cell-ca-cert | no |
| `-firecracker-kit` | `cmd/cell/microvm.go:44` | string `(empty)` | the microVM kit directory (firecracker, jailer, guest kernel, base rootfs images), extracted from its signed OCI artifact | yes on firecracker |
| `-firecracker-kit-digest` | `cmd/cell/microvm.go:45` | string `(empty)` | sha256:<hex> of the kit's manifest.json | yes on firecracker |
| `-firecracker-state-dir` | `cmd/cell/microvm.go:46` | string `(empty)` | the machines' state (jails, root clones, network state), on XFS with reflink=1 or btrfs (default <state-dir>/microvm) | no |
| `-firecracker-egress-address` | `cmd/cell/microvm.go:47` | string `(private default, microvm.go:47)` | the host address the cell's egress (proxy and resolver) listens on, outside the claim pool | no |
| `-firecracker-memory-mb` | `cmd/cell/microvm.go:48` | int `2048` | a machine's memory when its claim asks none | no |
| `-firecracker-cpus` | `cmd/cell/microvm.go:49` | int `2` | a machine's vCPUs when its claim asks none | no |
| `-firecracker-max-memory-mb` | `cmd/cell/microvm.go:50` | int `0` | the most memory one claim may ask (default: -firecracker-memory-mb) | no |
| `-firecracker-observer-tls-dir` | `cmd/cell/microvm.go:51` | string `/etc/kodus/cell/observer-server` | cert.pem and key.pem of the observers (for -observer-server-name) and ca.pem, the CA of -observer-cert | no |
| `-firecracker-max-cpus` | `cmd/cell/microvm.go:52` | int `0` | the most vCPUs one claim may ask (default: -firecracker-cpus) | no |
| `-sandbox-disk-mbps-per-cpu` | `cmd/cell/microvm.go:53` | int `0` | a sandbox's disk bandwidth per vCPU, MB/s | no |
| `-sandbox-disk-iops-per-cpu` | `cmd/cell/microvm.go:54` | int `0` | a sandbox's disk operations per second per vCPU | no |
| `-sandbox-net-mbps-per-cpu` | `cmd/cell/microvm.go:55` | int `0` | a sandbox's network bandwidth each way per vCPU, Mbit/s | no |
| `-gvisor-io-limits` | `cmd/cell/microvm.go:56` | bool `false` | bound each workload container's disk and network by the -sandbox-*-per-cpu rates (off until proven on the production hosts: a container whose veth cannot be shaped is refused) | no (off until proven) |
| `-firecracker-mirror` | `cmd/cell/microvm.go:57` | string `(empty)` | the cell's mirror as the VMs name it (http://mirror.cell.internal:8080, the egress's -mirror-listen port on -firecracker-egress-address): every build gets its npm, PyPI and Go build args,... | no |
| `-firecracker-data-gb` | `cmd/cell/microvm.go:58` | int `40` | an environment's data disk (Docker's images, volumes and build cache), GiB | no |

### `cell register` and `cell renew` (`cmd/cell/register.go`)

Enrollment. 10 flags. Env: `KODUS_CELL_CONFIG`, `KODUS_HUB_HTTPS_URL`, `KODUS_CELL_REGISTRATION_TOKEN` (secret, never log). `cell preflight` takes the cell flags plus `-json` and `-network` (`cmd/cell/preflight.go:71`).

| Flag | Where | Type / default | Effect | Must set? |
|---|---|---|---|---|
| `-config` | `cmd/cell/register.go:37` | string `env KODUS_CELL_CONFIG` | cell config file: its tls paths are where the files are written (renew: read) and its hubUrl is the default -hub | no |
| `-hub` | `cmd/cell/register.go:38` | string `env KODUS_HUB_HTTPS_URL` | hub base URL, https://host:port | yes |
| `-ca` | `cmd/cell/register.go:39` | string `(empty)` | PEM of the CA that signs the hub's TLS certificate | yes (pins the hub CA) |
| `-out` | `cmd/cell/register.go:40` | string `/etc/kodus/cell` | directory for key.pem, cert.pem, ca.pem and issuer.pem (unless -config names them) | no |
| `-token` | `cmd/cell/register.go:44` | string `(empty)` | one-time registration token (or KODUS_CELL_REGISTRATION_TOKEN) | yes (secret, never log) |
| `-if-unregistered` | `cmd/cell/register.go:45` | bool `false` | do nothing when a cell certificate is already where register would write it | no |
| `-topology` | `cmd/cell/register.go:46` | string `(empty)` | the token's topology (hybrid \| self_hosted) | no |
| `-bootstrap` | `cmd/cell/register.go:47` | string `(empty)` | a fleet host's bootstrap file (JSON hubUrl, hubCa, token) its provider wrote | fleet hosts only |
| `-cert` | `cmd/cell/register.go:49` | string `(empty)` | current cell certificate (default the cell's cert file) | no |
| `-key` | `cmd/cell/register.go:50` | string `(empty)` | current cell key (default the cell's key file) | no |

### Egress proxy (`cmd/egress`)

Read by the egress proxy container. 33 flags (`-deny-hosts`, `-owned-hosts` from `internal/netguard/operator.go`).

| Flag | Where | Type / default | Effect | Must set? |
|---|---|---|---|---|
| `-listen-tls` | `cmd/egress/main.go:55` | string `:443` | redirected TLS traffic | no |
| `-listen-http` | `cmd/egress/main.go:56` | string `:80` | redirected plain HTTP traffic | no |
| `-dns-listen` | `cmd/egress/main.go:57` | string `(empty)` | also serve the cell resolver here (udp and tcp), sharing the policy store and answers | no |
| `-control` | `cmd/egress/main.go:58` | string `:9443` | control port (mTLS, cell agent only) | no |
| `-cert` | `cmd/egress/main.go:59` | string `/etc/kodus/egress/cert.pem` | control port certificate | yes (files must exist) |
| `-key` | `cmd/egress/main.go:60` | string `/etc/kodus/egress/key.pem` | control port key | yes (files must exist) |
| `-ca` | `cmd/egress/main.go:61` | string `/etc/kodus/egress/ca.pem` | CA of the cell agent certificate | yes (files must exist) |
| `-agent-cn` | `cmd/egress/main.go:62` | string `(empty)` | the cell agent's certificate CN (the cell id): the control port answers no other certificate of -ca; with no pin (and no `-agent-spki`) the proxy refuses to start unless `-dev` | yes (pin it) |
| `-agent-spki` | `cmd/egress/main.go:63` | string `(empty)` | hex SHA-256 of the agent certificate's public key, pinned with or instead of -agent-cn | no |
| `-dev` | `cmd/egress/main.go:64` | bool `false` | development only: start the control port with no pinned agent (any certificate of -ca is answered) | no |
| `-mirror-listen` | `cmd/egress/main.go:65` | string `(empty)` | address of the registry mirror the claims reach as mirror.cell.internal (empty: no mirror) | yes if mirrors are used (empty: no mirror) |
| `-mirror-go-upstream` | `cmd/egress/main.go:66` | string `https://proxy.golang.org` | the Go module proxy the mirror pulls through | no |
| `-mirror-go-sumdb` | `cmd/egress/main.go:67` | string `https://sum.golang.org` | the Go checksum database the mirror proxies (empty: not proxied) | no |
| `-mirror-npm-upstream` | `cmd/egress/main.go:68` | string `https://registry.npmjs.org` | the npm registry the mirror reads through, under /npm/ (empty: no npm mirror) | no |
| `-mirror-pypi-index` | `cmd/egress/main.go:69` | string `https://pypi.org` | the PyPI index the mirror reads through, under /pypi/simple/ (empty: no PyPI mirror) | no |
| `-mirror-pypi-files` | `cmd/egress/main.go:70` | string `https://files.pythonhosted.org` | where PyPI's files are, under /pypi/files/ | no |
| `-mirror-public-url` | `cmd/egress/main.go:71` | string `(empty)` | the mirror as the machines name it, for the file URLs of an npm or PyPI index (empty: http://mirror.cell.internal:<port of -mirror-listen>) | no |
| `-mirror-oci-upstream` | `cmd/egress/main.go:72` | string `https://registry-1.docker.io` | the registry the mirror pulls images through (Docker Hub) | no |
| `-mirror-oci-auth` | `cmd/egress/main.go:73` | string `https://auth.docker.io/token` | the token service of that registry | no |
| `-mirror-cache-dir` | `cmd/egress/main.go:74` | string `(empty)` | directory of the OCI mirror's blob cache, shared by the cell's claims (empty: nothing is kept) | yes if mirror (empty: nothing is kept) |
| `-mirror-cache-max-gb` | `cmd/egress/main.go:75` | float64 `20` | size bound of that cache; the least recently used blobs go first | tune |
| `-mirror-tag-ttl` | `cmd/egress/main.go:76` | duration `10m` | how long a tag's manifest is served before the registry is asked again | no |
| `-mirror-tag-stale` | `cmd/egress/main.go:77` | duration `6h` | how long after the registry last confirmed a tag it may be served while the registry fails | no |
| `-mirror-oci-auth-file` | `cmd/egress/main.go:78` | string `(empty)` | file with {"username","token"} of a Docker Hub account to pull as, for its rate limit only: a repository an anonymous client cannot pull is refused (empty: anonymous) | if Docker Hub rate limit bites |
| `-agent-pub` | `cmd/egress/plane.go:31` | string `/etc/kodus/egress/agent.pub.pem` | the agent's ed25519 policy key | yes (policy key; file must exist) |
| `-upstream-dns` | `cmd/egress/plane.go:32` | string the AWS VPC resolver (:53) | recursive resolver the proxy resolves with (host:port), or resolv.conf for the first nameserver of /etc/resolv.conf (a Kubernetes pod's cluster DNS). A question with no answer in 1 s, or with SERVFAIL, is asked up to 3 times (`upstreamWaits`) | if not on AWS (default is the AWS resolver) |
| `-deny-exceptions` | `cmd/egress/plane.go:34` | string `(empty)` | deprecated name of -owned-hosts | no |
| `-injector-addr` | `cmd/egress/plane.go:35` | string `(empty)` | host:port of the injector's -listen as this proxy reaches it: credentialed hosts (org secrets, credentials) go there | yes (empty: a policy naming a credentialed host is refused) |
| `-transparent` | `cmd/egress/plane.go:36` | bool `true` | check SO_ORIGINAL_DST against the addresses handed or resolved | no |
| `-upload-budget-mb` | `cmd/egress/plane.go:37` | int64 `64` | MB a claim may send out over all its connections before egress.upload_budget.exceeded is logged and counted (D8, observe only: nothing is cut) | no (observe only) |
| `-claim-subnets` | `cmd/egress/plane.go:38` | string `netguard default pool` | comma-separated pool the claim networks take their subnets from | no |
| `-internal-cidrs` | `cmd/egress/plane.go:39` | string `(empty)` | comma-separated networks the cell owns (mirror, evidence endpoint) | yes (mirror and evidence endpoint ranges) |
| `-deny-hosts` | `internal/netguard/operator.go:24` | string `(empty)` | hosts the operator denies on top of the Kodus list (same value on proxy and resolver, else policy push refused) | no |
| `-owned-hosts` | `internal/netguard/operator.go:25` | string `(empty)` | hosts the cell owns (evidence bucket), let through the Kodus deny list (same value on proxy and resolver) | no |

### Injector (`cmd/injector`)

Read by the injector (org secrets, cell CA). 26 flags. Key files and the vault key file are secret, never log.

| Flag | Where | Type / default | Effect | Must set? |
|---|---|---|---|---|
| `-listen` | `cmd/injector/main.go:53` | string `:8443` | address the proxy forwards credentialed hosts to | no |
| `-control` | `cmd/injector/main.go:54` | string `:9445` | control port (mTLS, cell agent only) | no |
| `-trusted-proxies` | `cmd/injector/main.go:55` | string `(empty)` | comma-separated IPv4 addresses the egress proxies connect from, the only ones allowed to send PROXY v1 (the egress's -injector-addr names this injector) | yes (the egress proxies connect from) |
| `-claim-subnets` | `cmd/injector/main.go:56` | string `netguard default pool` | comma-separated pool the claim networks take their subnets from | no |
| `-internal-cidrs` | `cmd/injector/main.go:57` | string `(empty)` | the cell's own networks, as on the proxy | yes |
| `-cell-ca-cert` | `cmd/injector/main.go:58` | string `/etc/kodus/injector/cell-ca.pem` | cell CA certificate (signs the VM-facing leaves) | yes (files must exist) |
| `-cell-ca-key` | `cmd/injector/main.go:59` | string `/etc/kodus/injector/cell-ca.key.pem` | cell CA key | yes (secret file, never log) |
| `-cert` | `cmd/injector/main.go:60` | string `/etc/kodus/injector/cert.pem` | control certificate | yes |
| `-key` | `cmd/injector/main.go:61` | string `/etc/kodus/injector/key.pem` | control key | yes |
| `-ca` | `cmd/injector/main.go:62` | string `/etc/kodus/injector/ca.pem` | CA of the cell agent certificate | yes |
| `-agent-pub` | `cmd/injector/main.go:65` | string `/etc/kodus/injector/agent.pub.pem` | the agent's ed25519 policy key | yes |
| `-agent-cn` | `cmd/injector/main.go:66` | string `(empty)` | the cell agent's certificate CN (the cell id): the control port answers no other certificate of -ca; with no pin (and no `-agent-spki`) the process refuses to start unless `-dev` | yes (pin it) |
| `-agent-spki` | `cmd/injector/main.go:67` | string `(empty)` | hex SHA-256 of the agent certificate's public key, pinned with or instead of -agent-cn | no |
| `-dev` | `cmd/injector/main.go:68` | bool `false` | development only: start the control port with no pinned agent (any certificate of -ca is answered); never on a host that runs customer code | no |
| `-max-inspected-response-gb` | `cmd/injector/main.go:69` | int64 `16` | largest response a read on the inspected tier (a download: an image layer, a toolchain) may have, in GiB, 1 to 1024 | tune (16) |
| `-metrics-addr` | `cmd/injector/main.go:70` | string `off` | address of /metrics (Prometheus text format: swaps, alerts, cell_openbao_up) | no (off) |
| `-openbao-addr` | `cmd/injector/secrets.go:22` | string `(empty)` | OpenBao origin (https://host:8200) holding the org secrets | yes if org secrets are used (empty: no store) |
| `-openbao-mount` | `cmd/injector/secrets.go:23` | string `runtime-kv` | KV v2 mount of the org secrets | no |
| `-openbao-ca` | `cmd/injector/secrets.go:24` | string `(empty)` | CA that signs OpenBao's certificate | no |
| `-openbao-role-id-file` | `cmd/injector/secrets.go:25` | string `(empty)` | a dedicated cell's static AppRole role id (0600), narrowed to its org; empty on the shared store (the hub mints a token per claim) | no (dedicated cell only; both files or none) |
| `-openbao-secret-id-file` | `cmd/injector/secrets.go:26` | string `(empty)` | the dedicated cell's AppRole secret id (0600) | no (with -openbao-role-id-file) |
| `-openbao-client-cert` / `-openbao-client-key` | `cmd/injector/secrets.go:45` | string `/etc/kodus/cell/identity/cert.pem` / `key.pem` | client certificate presented to an OpenBao that requires one (`docker/openbao/listener/mtls.hcl`): the cell's identity, re-read after each renewal. At the defaults, a host with no identity there presents none; named, a pair that does not load stops the injector | no (defaults are the identity `cell register` writes) |
| `-openbao-via-hub` / `-openbao-hub-ca` | `cmd/injector/secrets.go:49` | string, empty / `/etc/kodus/cell/identity/ca.pem` | `wss://host:port` of the hub to reach OpenBao through (`/cells/vault`, the hub's vault relay); needs the client certificate (the hub admits the cell on it) and the hub's CA. Empty: dial `-openbao-addr` directly | Cloud: yes (OpenBao has no public address) |
| `-vault-dir` | `cmd/injector/vault.go:14` | string `(empty)` | private encrypted owner-cell vault directory (0700) | no |
| `-vault-key-file` | `cmd/injector/vault.go:15` | string `(empty)` | private raw 32-byte owner-cell key file (0600), outside the vault directory | no |
| `-vault-cell-id` | `cmd/injector/vault.go:16` | string `(empty)` | cell identity authenticated by the vault encryption | no |
| `-vault-admin-socket` | `cmd/injector/vault.go:17` | string `(empty)` | optional owner-local Unix management socket in an existing private 0700 directory | no |

### Resolver (`cmd/resolver`)

Read by the cell DNS resolver. 13 flags.

| Flag | Where | Type / default | Effect | Must set? |
|---|---|---|---|---|
| `-listen` | `cmd/resolver/main.go:50` | string `:53` | DNS address (udp and tcp) | no |
| `-control` | `cmd/resolver/main.go:51` | string `:9444` | control port (mTLS, cell agent only) | no |
| `-cert` | `cmd/resolver/main.go:52` | string `/etc/kodus/resolver/cert.pem` | control certificate | yes |
| `-key` | `cmd/resolver/main.go:53` | string `/etc/kodus/resolver/key.pem` | control key | yes |
| `-ca` | `cmd/resolver/main.go:54` | string `/etc/kodus/resolver/ca.pem` | CA of the cell agent certificate | yes |
| `-agent-cn` | `cmd/resolver/main.go:55` | string `(empty)` | the cell agent's certificate CN (the cell id): the control port answers no other certificate of -ca; with no pin (and no `-agent-spki`) the process refuses to start unless `-dev` | yes (pin it) |
| `-agent-spki` | `cmd/resolver/main.go:56` | string `(empty)` | hex SHA-256 of the agent certificate's public key, pinned with or instead of -agent-cn | no |
| `-dev` | `cmd/resolver/main.go:57` | bool `false` | development only: start the control port with no pinned agent (any certificate of -ca is answered); never on a host that runs customer code | no |
| `-agent-pub` | `cmd/resolver/main.go:121` | string `/etc/kodus/resolver/agent.pub.pem` | the agent's ed25519 policy key | yes |
| `-upstream` | `cmd/resolver/main.go:122` | string the AWS VPC resolver (:53) | recursive resolver for allowed names | if not on AWS (default is the AWS resolver) |
| `-claim-subnets` | `cmd/resolver/main.go:123` | string `netguard default pool` | comma-separated pool the claim networks take their subnets from | no |
| `-internal-cidrs` | `cmd/resolver/main.go:124` | string `(empty)` | comma-separated networks the cell owns (mirror, evidence endpoint) | yes (same as egress) |
| `-deny-hosts` | `internal/netguard/operator.go:24` | string `(empty)` | as on the egress proxy; must be the same value | same value as egress |
| `-owned-hosts` | `internal/netguard/operator.go:25` | string `(empty)` | as on the egress proxy; must be the same value | same value as egress |

### Observer (`cmd/observer`)

Runs per claim under gVisor. 7 flags. Env: `KODUS_CELL_ID`, `KODUS_OBSERVER_SQL_DSN` (secret-ish, never log), `KODY_RUNTIME_DEV` (`cmd/observer/main.go:24`, gate for `-insecure-dev`).

| Flag | Where | Type / default | Effect | Must set? |
|---|---|---|---|---|
| `-listen` | `cmd/observer/main.go:38` | string `:7443` | address for the cell agent | no |
| `-cell-id` | `cmd/observer/main.go:39` | string `env KODUS_CELL_ID` | cell id | yes |
| `-cert` | `cmd/observer/main.go:40` | string `/etc/kodus/observer/cert.pem` | server certificate | yes |
| `-key` | `cmd/observer/main.go:41` | string `/etc/kodus/observer/key.pem` | server key | yes |
| `-ca` | `cmd/observer/main.go:42` | string `/etc/kodus/observer/ca.pem` | CA of the cell agent's certificate | yes |
| `-sql-dsn` | `cmd/observer/main.go:46` | string `env KODUS_OBSERVER_SQL_DSN` | DSN template, e.g. postgres://kody_observer@{address}/app?sslmode=disable | yes (secret-ish: DSN may carry credentials, never log) |
| `-insecure-dev` | `cmd/observer/main.go:43` | bool `false` | plain HTTP, local development only (needs KODY_RUNTIME_DEV=1) | no |

### Reaper (`cmd/reaper`)

Removes orphaned cell resources; run by a timer or looped. 8 flags. Env: `KODUS_CELL_ID`.

| Flag | Where | Type / default | Effect | Must set? |
|---|---|---|---|---|
| `-cell-id` | `cmd/reaper/main.go:42` | string `env KODUS_CELL_ID` | cell id (kodus:cell tag) | yes (or -cell-cert) |
| `-driver` | `cmd/reaper/main.go:43` | string `(empty)` | docker-gvisor \| microvm (required) | yes |
| `-workdir` | `cmd/reaper/main.go:45` | string `/var/lib/kodus-cell` | the cell's -workdir (builds, caches and resolv.conf under compose/) | no |
| `-gvisor-egress-container` | `cmd/reaper/main.go:46` | string `(empty)` | the cell's egress container, which leaves a claim network before it goes | no |
| `-cell-cert` | `cmd/reaper/main.go:47` | string `(empty)` | the cell's identity certificate (cert.pem cell register wrote): its CN is the cell id, when -cell-id is empty (a cell's id exists only after it registered) | yes (or -cell-id) |
| `-firecracker-state-dir` | `cmd/reaper/main.go:48` | string `/var/lib/kodus-cell/state/microvm` | microvm: the cell's -firecracker-state-dir | no |
| `-once` | `cmd/reaper/main.go:49` | bool `false` | run one pass and exit (systemd timer, cron) | no |
| `-every` | `cmd/reaper/main.go:50` | duration `time.Minute` | interval when looping | no |

### Cell environment variables

| Variable | Where | Reads | Effect | Must set? |
|---|---|---|---|---|
| `KODY_RUNTIME_DEV` | `apps/runtime-cell/internal/drivers/localdocker/driver.go:44` | cell, observer | `1` is the second half of the local-docker gate (with `-dev-insecure-local-docker`) and of observer `-insecure-dev` | never in production |
| `RUNTIME_OPENBAO_CLIENT_CERT_FILE` / `RUNTIME_OPENBAO_CLIENT_KEY_FILE` | `apps/runtime-cell/cmd/cell/environment_bindings.go:39` | cell agent (environment credential reads, with `RUNTIME_OPENBAO_ADDR`, `_MOUNT`, `_CA_FILE`) | the client certificate presented to OpenBao; unset: the agent's own identity (`-cert`, `-key`), re-read after each renewal; both or neither | no |
| `RUNTIME_OPENBAO_VIA_HUB` | `apps/runtime-cell/cmd/cell/environment_bindings.go:21` | cell agent | `wss://host:port` of the hub: environment credential reads go through its vault relay, the hub verified against `-ca`; the hello then names `vaultRelay`. Unset: direct | Cloud: yes |
| `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | `apps/runtime-cell/internal/telemetry/telemetry.go:118` | cell processes | traces over OTLP/HTTP when either is set; none otherwise | yes |
| `OTEL_SERVICE_NAME` | `telemetry.go:110` | cell processes | overrides service.name | no |
| `DOCKER_HOST` / `DOCKER_CONTEXT` | `apps/runtime-cell/internal/dockercli/cgroup.go:17,19` | cell | which Docker the cell talks to | if not the default socket |

## Control plane (`apps/runtime`, `libs/runtime`, `libs/runtime-publish`)

Loaders: hub `loadRuntimeConfig`, worker `loadWorkerConfig` (includes the hub set), fleet `loadFleetConfig`, `runtime-fleet apply` `loadFleetApplyConfig` (only `RUNTIME_DATABASE_URL`, `RUNTIME_FLEET_FAKE_PROVIDER` and `RUNTIME_FLEET_POOLS`), edge `loadPreviewEdgeConfig`, all in `apps/runtime/src/shared/config.ts`. Integer knobs are validated at boot; a bad value stops the process without echoing it. 101 hub and worker variables.

### Hub and worker (`apps/runtime/src/hub`, `src/worker`)

| Variable | Where | Reads | Type / default | Effect | Must set? |
|---|---|---|---|---|---|
| `RUNTIME_DATABASE_URL` | `apps/runtime/src/shared/config.ts:307` | hub, worker, fleet, edge | url, dev default localhost | Runtime Postgres (own DB, own broker user) | yes |
| `RUNTIME_RABBITMQ_URL` | `apps/runtime/src/shared/config.ts:308` | hub, worker, fleet | url, dev default localhost | broker for commands and Run events | yes |
| `RUNTIME_HUB_PORT` | `apps/runtime/src/shared/config.ts:299` | hub | int, 3410 | public listener: cells (/cells, /cells/register, /cells/renew, /health) | no |
| `RUNTIME_HUB_INTERNAL_PORT` | `apps/runtime/src/shared/config.ts:300` | hub | int, hub port + 1 | internal listener, worker to hub (/internal/*); must differ from the public port | no |
| `RUNTIME_HUB_PROXY_PROTOCOL_FROM` | `apps/runtime/src/shared/config.ts` (`proxyProtocolFrom`), `apps/runtime/src/hub/http/proxy-protocol.ts` | hub | comma-separated addresses or CIDRs, empty (off) | TCP proxies in front of the public listener that send a PROXY protocol v1/v2 header: a connection from one of them must start with it, and the address it states is the client (the `/cells/register` rate limit keys on it). Any other peer is known by its socket address, as with it unset. List only the proxies themselves (the load balancer's addresses or its subnet), never a range clients connect from: a listed peer can state any source address, so a client inside a listed range can forge its own and get past the per-address limits | no |
| `RUNTIME_HUB_URL` | `apps/runtime/src/shared/config.ts:335` | worker, fleet | url, localhost:<internal port> | where a worker reaches a hub internal listener (Run events, releases) | yes |
| `RUNTIME_REPLICA_ID` | `apps/runtime/src/shared/config.ts:336` | hub, edge | string, hub-<pid> | this replica id; unique per replica | yes (stable per replica) |
| `RUNTIME_REPLICA_URL` | `apps/runtime/src/shared/config.ts:337` | hub | url, localhost:<internal port> | this replica internal listener as the worker reaches it (written on the cell session) | yes |
| `RUNTIME_METRICS_PORT` | `apps/runtime/src/shared/config.ts:340` | hub, worker, fleet, edge | int >= 1, unset = no /metrics | Prometheus endpoint of the process | if scraped |
| `RUNTIME_STREAM_STORE` | `apps/runtime/src/shared/config.ts:310` | hub (the API reads `API_RUNTIME_STREAM_STORE`) | file \| postgres, postgres | where the Run stream lives; file needs a shared volume | no |
| `RUNTIME_STREAM_DIR` | `apps/runtime/src/shared/config.ts:309` | hub (the API reads `API_RUNTIME_STREAM_DIR`) | path, /tmp/kody-runtime-streams | directory for the file store; with postgres, read only for Runs written before the switch | no |
| `RUNTIME_TLS_CA` | `apps/runtime/src/shared/config.ts:311` | hub, worker, fleet, edge | file path (PEM) | CA that signs cell certificates (hub); hub CA pinned by workers and new fleet hosts | yes in production |
| `RUNTIME_TLS_CA_KEY` | `apps/runtime/src/shared/config.ts:314` | hub | file path (secret, never log) | CA key that signs cell certificates | yes in production (hub) |
| `RUNTIME_TLS_CERT` | `apps/runtime/src/shared/config.ts:315` | hub | file path (PEM) | hub server certificate | yes in production (hub) |
| `RUNTIME_TLS_KEY` | `apps/runtime/src/shared/config.ts:316` | hub | file path (secret, never log) | hub server key | yes in production (hub) |
| `RUNTIME_TLS_WORKER_CA` | `apps/runtime/src/shared/config.ts:290` | hub | file path (PEM) | CA that issues worker client certificates; production refuses a TLS hub without it | yes in production (hub) |
| `RUNTIME_WORKER_TLS_CERT` | `apps/runtime/src/shared/config.ts:318` | worker, fleet | file path (PEM) | worker OU=worker client certificate (fleet: its own client certificate) | yes in production |
| `RUNTIME_WORKER_TLS_KEY` | `apps/runtime/src/shared/config.ts:319` | worker, fleet | file path (secret, never log) | worker client key | yes in production |
| `RUNTIME_WORKER_ALLOWED_CNS` | `apps/runtime/src/shared/config.ts:291` | hub | csv, empty | worker CNs the internal listener accepts; production refuses a TLS hub when empty | yes in production (hub) |
| `RUNTIME_FLEET_ALLOWED_CNS` | `apps/runtime/src/shared/config.ts:326` | hub | csv, empty | the only callers of /internal/fleet routes; empty: fleet routes refuse everyone; may not overlap worker CNs | yes if a fleet runs |
| `RUNTIME_MANAGED_CELLS` | `apps/runtime/src/shared/config.ts:330` | hub | JSON {cellId: cert serial}, {} | Kodus-managed cells that get a runtime_cells row at boot | if managed cells |
| `RUNTIME_ORG_SHARED_CLAIM_CAP` | `apps/runtime/src/shared/config.ts:344` | hub, worker | int >= 1, 64 | claims one org may hold on shared cells (legacy acquires and paired admission); a suite shard is held to the cap less `RUN_PAIR_HEADROOM` (2, `cell-directory.ts`), so a Run's base and PR still fit beside a suite | tune |
| `RUNTIME_MACHINE_MINUTES_PER_ORG_DAY` | `apps/runtime/src/shared/config.ts:345` | hub (the API shows `API_RUNTIME_MACHINE_MINUTES_PER_ORG_DAY`) | int >= 0, 10000 | machine minutes per org per UTC day the hub admits; 0 = unlimited but counted | tune |
| `RUNTIME_SANDBOX_MEMORY_MB` | `apps/runtime/src/shared/config.ts:346` | hub | int, 2048 (bounded by machine-size limits) | memory a no-size code sandbox is admitted at on a cell whose hello names no sandboxSize | no |
| `RUNTIME_PRODUCT_SECRETS_READ_URL` | `apps/runtime/src/shared/config.ts:347` | hub | url (secret, never log), unset | product Postgres read-only role for org secret id/name/hosts; unset: no claim gets org secrets | if org secrets |
| `RUNTIME_OPENBAO_ADDR` | `apps/runtime/src/hub/claims/claim-secret-tokens.ts:106` | hub | https origin, unset | OpenBao the hub mints each claim's secrets token in; unset (with the read URL set): a cell without a static identity gets no token and drops the claim's secrets (warned at start) | if org secrets |
| `RUNTIME_OPENBAO_MOUNT` | `apps/runtime/src/hub/claims/claim-secret-tokens.ts:116` | hub | runtime-kv or unset | the static claim policies hard-code `runtime-kv`; any other value stops the hub at start | no |
| `RUNTIME_OPENBAO_CA_FILE` | `apps/runtime/src/hub/claims/claim-secret-tokens.ts:118` | hub | file path | CA of OpenBao's certificate (verified; there is no skip) | if private CA |
| `RUNTIME_OPENBAO_ROLE_ID_FILE` / `RUNTIME_OPENBAO_SECRET_ID_FILE` | `apps/runtime/src/hub/claims/claim-secret-tokens.ts:112` | hub | file paths, 0600 (secret, never log) | the hub's AppRole `kodus-runtime-hub`; read at each login | with ADDR |
| `RUNTIME_OPENBAO_CLIENT_CERT_FILE` / `RUNTIME_OPENBAO_CLIENT_KEY_FILE` | `apps/runtime/src/hub/claims/claim-secret-tokens.ts:119` | hub | file paths (key: secret, never log), unset | client certificate presented to an OpenBao that requires one, read on each request (a renewed pair is used at once); both or neither, checked at start. Its CA is a client CA of OpenBao's `client-ca.pem`, never the hub's cell CA Prod OpenBao has `client_cert_required`: without them no claim gets a secret token (mint, revoke, sweep) | if OpenBao runs `listener/mtls.hcl` (yes in production) |
| `RUNTIME_OPENBAO_CLAIM_TOKEN_SWEEP_SECONDS` | `apps/runtime/src/hub/claims/claim-secret-tokens.ts:130` | hub | int 30..3600, 300 | how often the hub revokes the claim tokens of claims that ended without their revoke (also once at start); bounds how long such a token outlives its claim | no |
| `RUNTIME_OPENBAO_RELAY` | `apps/runtime/src/shared/config.ts:802` | hub, fleet | `on` / `off`, default off | `on`: accept `/cells/vault` from cells holding a live claim with secrets and pipe it to `RUNTIME_OPENBAO_ADDR`'s host and port only (1 MiB, 60 s per stream, 32 streams a cell at once on a replica, `hub/gateway/vault-relay.ts`); needs `RUNTIME_OPENBAO_ADDR` (https), else the hub does not start. On the fleet: new hosts are told the vault's address and CA in their enrollment (`RUNTIME_OPENBAO_CA_FILE` required) and read through the hub; needs a cell base that knows the field | Cloud: yes |
| `RUNTIME_IMAGE_STORE_SIGNING_KEY` | `apps/runtime/src/shared/config.ts:348` | hub | file path (EC P-256 PEM, secret), unset | signs image-store registry tokens; unset: pools with an oci-registry store get no grant and build cold | YES (cache path) |
| `RUNTIME_PR_IMAGE_WAIT_SECONDS` | `apps/runtime/src/shared/config.ts:349` | hub | int 0..7200, 1800 | the PR image wait of a caller that sends no suite deadline (a Run's suite shard sends its suite's deadline, `prImageDeadlineAt`, and waits until it, clamped to 90 min, while the image can still arrive); then the shard is refused with the cause | tune |
| `RUNTIME_MAX_TOKENS_PER_RUN` | `apps/runtime/src/shared/config.ts:350` | hub, worker (the API: `API_RUNTIME_MAX_TOKENS_PER_RUN`) | int >= 1, unset = no limit | an operator's cap on the tokens one Run may spend (the API reads `API_RUNTIME_LLM_MAX_TOKENS_PER_RUN` first); without it a Run is bounded by its steps and its time | no |
| `RUNTIME_LLM_GATEWAY_URL` | `apps/runtime/src/shared/config.ts:351` | hub, worker | url, unset | product LLM gateway base URL; unset: recorded responses (no real LLM); required with RUNTIME_PLANNER_HOST=worker | YES (no LLM without it) |
| `RUNTIME_PREVIEW_DOMAIN` | `apps/runtime/src/shared/config.ts:365` | hub, worker, edge (the API and product worker: `API_RUNTIME_PREVIEW_DOMAIN`, same domain) | bare DNS name, unset | registrable domain previews are served under; unset: previews off everywhere | if previews |
| `RUNTIME_PREVIEW_TUNNEL_URL` | `apps/runtime/src/shared/config.ts:367` | hub | wss://host[:port]/v1/cells/tunnel | edge tunnel URL the hub tells cells to dial | if previews |
| `RUNTIME_DURABLE_ADMISSION` | `apps/runtime/src/shared/config.ts:297` | hub, worker | 0\|1\|true\|false, 0 | opt-in durable admission; enable on both hub and worker; requires RUNTIME_SWEEPER | no (opt-in) |
| `RUNTIME_ENV_DRIVER` | `apps/runtime/src/shared/config.ts:289` | worker | fake \| hub, hub | environment driver; fake is refused in the production image | no |
| `RUNTIME_ORG_CONCURRENCY` | `apps/runtime/src/shared/config.ts:342` | worker | int >= 1, 32 | Runs of one org that run at once (also per-org executing admission); a deployment-wide value, lower it per deployment to hold an org back | tune |
| `RUNTIME_GLOBAL_CONCURRENCY` | `apps/runtime/src/shared/config.ts:343` | worker | int >= 1, 128 | Runs across the app; upper bound of setup, suite and worker concurrency | tune |
| `RUNTIME_PRODUCTION_IMAGE` | `apps/runtime/src/shared/config.ts:277` | hub, worker, fleet, edge (the API: `API_RUNTIME_PRODUCTION_IMAGE`) | 1, unset (NODE_ENV=production also counts) | turns on production checks: refuses dev switches and dev secrets | yes (set NODE_ENV=production) |
| `RUNTIME_DEV_ALLOW_INSECURE_CELLS` | `apps/runtime/src/shared/config.ts:288` | hub | 1, unset | dev only: accept cells whose driver has isolation `none` and cells started with `-dev` (the hub nacks `insecure_isolation` / `dev_cell` without it); mTLS is still required and verified (`hub-app.ts` requestCert, `cell-gateway.service.ts` authenticate); refused in the production image | never in production |
| `RUNTIME_TEST_ONLY_PLAINTEXT` | `apps/runtime/src/shared/config.ts:287` | hub, worker | 1, unset | test only: plain HTTP with shared tokens; refused in the production image | never in production |
| `RUNTIME_INTERNAL_TOKEN` | `apps/runtime/src/shared/config.ts:303` | hub, worker | string >= 16 (secret, never log) | bearer for the test-only plaintext mode | never in production |
| `RUNTIME_FLEET_INTERNAL_TOKEN` | `apps/runtime/src/shared/config.ts:333` | hub, fleet | string >= 16 (secret, never log) | fleet bearer in the test-only plaintext mode | never in production |
| `RUNTIME_CELL_TOKENS` | `apps/runtime/src/shared/config.ts:333` | hub | JSON (secret, never log) | cell tokens in the test-only plaintext mode | never in production |
| `RUNTIME_PLANNER_HOST` | `apps/runtime/src/shared/config.ts:459` | worker | product \| worker, product | where a Run test planner runs; `worker` also lets it work live on the base machine (commands and rehearsals answer in the same conversation); part of releaseVersion (workflows never resume on the other host) | no |
| `RUNTIME_RELEASE_VERSION` | `apps/runtime/src/shared/config.ts:455` | worker, fleet | 1-128 chars [A-Za-z0-9._-], dev: development | immutable release id DBOS uses to pick compatible workflow executions | yes in production |
| `RUNTIME_EXECUTOR_ID` | `apps/runtime/src/shared/config.ts:438` | worker, fleet | 1-128 chars, not local (alias DBOS__VMID); worker also `@auto` | DBOS executor id a restart recovers PENDING workflows for; unique and stable per replica. A fixed id never drains or fences (its `runtime_executors` row is a record). `@auto` (worker only): `<ServiceName>-<ECS task id>`, read at boot from the task metadata at `ECS_CONTAINER_METADATA_URI_V4` (`worker/drain/executor-identity.ts`); the slot is the ECS service name, and a task drains only for a newer task of another release in its slot that launched and beat since, so every deploy needs a new `RUNTIME_RELEASE_VERSION`; it also turns on the fence (a task whose last accepted heartbeat was sent more than 2 min ago, or that is drained, exits before its next step). `@auto` is outside the fixed ids' alphabet: releases before it refuse to boot on it (an image-only rollback sets a fixed id again). The first switch to `@auto` and any rollback from it to a fixed id must not overlap (ECS min 0 % / max 100 %); overlap (min 100 / max 200) only between `@auto` releases. Prod workers deploy at 0/100 with one task per service: with `@auto` and protection granted every deploy at 0/100 stalls, so the IAM grant and the move to 100/200 go together, right after the switch deploy; a rollback to a fixed id clears protection first (run-path.md, "Deploys and dead executors") | yes in production |
| `ECS_CONTAINER_METADATA_URI_V4` | `apps/runtime/src/shared/config.ts` (`workerExecutorOf`) | worker | http(s) URL, set by the ECS agent (not ours) | where `auto` reads `/task`: `TaskARN` (the task id) and `ServiceName` (the slot). `ServiceName` is there for a task of an ECS service: on Fargate always, on EC2 with container agent 1.63.1 or later. Missing or not 1-91 chars [A-Za-z0-9._-]: the worker refuses to boot | with auto |
| `ECS_AGENT_URI` | `apps/runtime/src/shared/config.ts` (`ecsTaskProtectionOf`) | worker | http(s) URL, set by the ECS agent (not ours) | ECS scale-in protection is on when `RUNTIME_EXECUTOR_ID=@auto` and this is set, off otherwise (a fixed id never calls it): held 20 min, renewed every 5 min while not drained, cleared once drained (`worker/drain/ecs-protection.ts`). Needs `ecs:UpdateTaskProtection` and `ecs:GetTaskProtection` on the task role and ECS agent >= 1.65.0 on EC2; a refused call (AccessDeniedException, a throttle, the agent down) is logged `drain.protection_failed` at warn once per reason and never stops the worker or the drain | no |
| `RUNTIME_SECRET_SEAL_KEY` | `apps/runtime/src/shared/config.ts:465` | worker, fleet (the API: `API_RUNTIME_SECRET_SEAL_KEY`, same key) | key (secret, never log) | opens repo and Run tokens inside the step that uses them; the dev key is refused in production | yes |
| `RUNTIME_EVIDENCE_SIGNING_SECRET` | `apps/runtime/src/shared/config.ts:475` | worker (the API: `API_RUNTIME_EVIDENCE_SIGNING_SECRET`, same value) | string (secret, never log) | signs evidence URLs; dev value refused in production | yes in production |
| `RUNTIME_EVIDENCE_STORE` | `apps/runtime/src/shared/config.ts:477` | worker and hub (the API: `API_RUNTIME_EVIDENCE_STORE`) | file \| s3, file | file: a local volume of one replica; s3: any replica (cells upload by presigned URL), and the worker stages the source tarballs of orgs connected with a personal GitHub token there for the hub's `/cells/source` (`sources/<org>/<repositoryId>/<sha>.tar.gz`, reused for 12 h, deleted by the org purge; give `sources/` a 1-day lifecycle rule); with file such a claim is blocked `source_unavailable` | yes with more than one worker (s3), and for personal-token orgs |
| `RUNTIME_SOURCE_LINK` | `apps/runtime/src/shared/config.ts` (`sourceLinks`), `apps/runtime/src/worker/env/source-stager.ts` (`link`) | worker | on \| off, on | on: for a repository whose download token is a source ticket, the worker first asks the product (`POST /internal/runtime/source-tarball/link`) for the forge's own signed archive URL; only GitHub on github.com with a PAT has one (GitHub's codeload URL, five minutes), sent to a `linkSource` cell as `repoSource: 'link'` so the cell downloads from GitHub and no byte crosses the hub (AWS egress). No link (GitLab, Azure Repos, Forgejo, Bitbucket, any self-hosted server GHES included, a redirect outside `codeload.github.com`, the product refused or did not answer) or no `linkSource` cell (blocker `link_source_unsupported`, asked again at once): the source is staged and relayed as before. Off: always staged | no |
| `RUNTIME_EVIDENCE_DIR` | `apps/runtime/src/shared/config.ts:542` | worker | path | directory of the file evidence store | if file store |
| `RUNTIME_EVIDENCE_PORT` | `apps/runtime/src/shared/config.ts:476` | worker | int >= 1 | port of the file store evidence server | if file store |
| `RUNTIME_EVIDENCE_UPLOAD_URL` | `apps/runtime/src/shared/config.ts:376` | worker | url | base URL cells upload evidence to (validated as a signable grant) | if evidence is uploaded |
| `RUNTIME_GIT_PROVIDER` | `apps/runtime/src/shared/config.ts:531` | worker | github\|gitlab\|bitbucket\|azure_repos\|forgejo, github | Git host the worker talks to | yes if not GitHub |
| `RUNTIME_GIT_API_BASE` | `apps/runtime/src/shared/config.ts:532` | worker | url, https://api.github.com | Git API base | yes if not github.com |
| `RUNTIME_LLM_FIXTURE` | `apps/runtime/src/shared/config.ts:534` | worker | file path, unset | recorded LLM responses (dev and tests) | never in production |
| `RUNTIME_SWEEPER` | `apps/runtime/src/shared/config.ts:454` | worker | false disables, on | durable repair sweeper; required by RUNTIME_DURABLE_ADMISSION | no |
| `DBOS_LOG_LEVEL` | `apps/runtime/src/shared/config.ts:537` | worker, fleet | string, warn | DBOS log level | no |
| `RUNTIME_ISOLATION_MINIMUM` | `apps/runtime/src/shared/config.ts:482` | worker | any \| kernel \| vm; kernel in production, any elsewhere | least isolation every Run and setup claim asks; the hub places a claim only on a satisfying cell | yes (a pool below it gets no claims) |
| `RUNTIME_MICROVM_REPOS` | `apps/runtime/src/shared/config.ts` `microvmReposOf` | worker | comma-separated `owner/repo`, empty | the claims (Run and setup) of these repositories ask `vm` isolation whatever the minimum is, so the hub places them only on a microVM cell (a pool labelled `isolation: microvm`); it used to send one environment to the Firecracker test pool, which was removed 2026-12-04 with the previous provider | dev only: no microVM pool exists now, so a repository in it is blocked `isolation_unavailable` |
| `RUNTIME_BROKER_PREFETCH` | `apps/runtime/src/shared/config.ts:479` | worker | int 1..100, 10 | unacked deliveries per lane (run, control); lock pool = 2x + 2 (the maintenance lock and the queue line, one pass per replica) | tune |
| `RUNTIME_COMMAND_MAX_RETRIES` | `apps/runtime/src/shared/config.ts:494` | worker | int 0..10, 5 (legacy WORKFLOW_QUEUE_WORKER_MAX_RETRIES) | bounded broker retries before durable admission | no |
| `RUNTIME_COMMAND_RETRY_DELAY_MS` | `apps/runtime/src/shared/config.ts:478` | worker | int 1..60000, 1000 (legacy WORKFLOW_QUEUE_WORKER_RETRY_DELAY_MS) | delay between those retries | no |
| `RUNTIME_PG_POOL_MAX` | `apps/runtime/src/shared/config.ts` `storePoolMax` | worker | int 2..1000, default `workflowSlotsPerReplica` + `PG_POOL_HEADROOM` (5): 39 at the defaults (20 Runs + 10 setups + 4 suites), 45 with durable admission (20 executions + 4 suites + 2 x 8 admission attempts) | Runtime Postgres store pool (stores, DBOS steps), one connection per workflow the replica may run at once plus headroom. A value below that need refuses to boot with a message naming the knobs. Postgres `max_connections` must cover it beside the lock pool (`2 x RUNTIME_BROKER_PREFETCH + 1`), DBOS's own pool (10) and the hub's: the dev composes set 300 (`docker-compose.dev.yml`) and 200 (`docker-compose.runtime.yml`) | only to raise; lower the concurrency instead |
| `RUNTIME_PG_CONNECTION_TIMEOUT_MS` | `apps/runtime/src/shared/config.ts:490` | worker | int 100..60000, 5000 | a wait for a Postgres connection fails instead of hanging | no |
| `RUNTIME_WORKER_CONCURRENCY` | `apps/runtime/src/shared/config.ts:521` | worker | int 1..global, min(10, global) | Runs and setups one replica runs at once | tune |
| `RUNTIME_SETUP_PER_ORG` | `apps/runtime/src/shared/config.ts:515` | worker | int 1..32, 4 | environment setups of one org at once | no |
| `RUNTIME_SETUP_CONCURRENCY` | `apps/runtime/src/shared/config.ts:480` | worker | int 1..64, 16 (capped by global) | setups at once across the app | no |
| `RUNTIME_SUITE_PER_ORG` | `apps/runtime/src/shared/config.ts:517` | worker | int 1..32, 8 | e2e suite runs of one org at once | no |
| `RUNTIME_SUITE_CONCURRENCY` | `apps/runtime/src/shared/config.ts:518` | worker | int 1..64, 16 (capped by global) | suite runs across the app | no |
| `RUNTIME_SUITE_SHORT_CYPRESS_BATCHES` | `apps/runtime/src/shared/config.ts` | worker | 0 or 1, 0 | Cypress CI with a queue, startup history, at least 360 s of estimated work and median pull startup at most 30 s. Grow smaller plans to one host per 75 s of work (`SHORT_BATCH_HOST_WORK_MS`), up to ten (`SHORT_BATCH_MAX_HOSTS`) within suite and pool limits. Request 60 s batches, one spec initially for late runners. Release idle passing hosts except one for recovery. With under 60 s left on a shard, yield to an active sibling with at least 60 s remaining or take one spec at a time. Near the end of the queue a pull takes at most its part of what is left (`tailTargetMs`, floor 15 s), so the last specs are shared |
| `RUNTIME_SUITE_MAX_HOSTS` | `apps/runtime/src/shared/config.ts:519` | worker | int 1..64, 20 | most hosts one suite run's first pass asks for, whatever suite.shards says (also capped by `SUITE_LIMITS.shards` 24 and the pool's `maxHosts`); the shard count is the fewest shards whose wall time meets `TARGET_SHARD_MS` (10 min from asking for a host to the last result, `libs/runtime/suite/balance.ts`): the stored spec work over what the target leaves after the shard's fixed cost, the stored claim time (`SHARD_CLAIM_KEY`: the PR build or image pull, and the boot) plus the runner start (`SHARD_START_KEY`); a fixed cost that leaves less than 1 min gives each shard half the target of specs (at least the longest spec), since each host past that repeats the whole build. So 53 min of specs with a 2 min start and a 3 min claim plans 11, with an 8 min claim also 11; 14 min of specs behind a 14 min build plans 3 | tune with the pool's spares |
| `API_RUNTIME_ASKED_RUNS_PER_PR_DAY` | `libs/runtime/api/infrastructure/runtime-api.config.ts` | api | int 1..10000, 100 | Runs asked by hand (`@kody runtime`, Run again, Run on this PR) on one PR and environment in 24 h; `@kody proof --all` never counts against it (`domain/trigger-rules.ts`) | tune |
| `RUNTIME_SUITE_BASELINE_CADENCE_HOURS` | `apps/runtime/src/shared/config.ts:520` | worker | int 1..720, 24 | main goes no longer than this without a full suite run | no |
| `RUNTIME_SUITE_SHARED_PR_IMAGE` | `apps/runtime/src/shared/config.ts` | worker | 0/1, 0 | 1: in CI mode one shard builds the PR side and pushes it, the others pull it (e2e-suites.md 10.3a); 0: every shard builds the PR side itself | no |
| `RUNTIME_ROUND_SNAPSHOTS` | `apps/runtime/src/shared/config.ts:522` | worker | 0\|1, 1 | each Run side keeps its ready claim as a round snapshot; resets restore it | no (on) |
| `RUNTIME_CAPACITY_WAIT_MAX_MS` | `apps/runtime/src/shared/config.ts:523` | worker | int 0..1800000, 1800000 | longest a Run side waits for room on a host, then ends timed_out with no_capacity; 0: no wait | tune |
| `RUNTIME_QUEUE_TIMEOUT_MS` | `apps/runtime/src/shared/config.ts:481` | worker | int 300000..14400000, 7200000 (2 h) | how long a Run may wait in the queue before timed_out. 2 h: a 50-org burst at the default 20 Runs at once is three waves, a Run holds its slot up to 45 min, so the last wave starts within ~90 min (30 min, the old default, timed out every burst's tail as "no capacity") | tune for bursts |
| `RUNTIME_DBOS_RETENTION_DAYS` | `apps/runtime/src/shared/config.ts:526` | worker | int 8..3650, 30 | hourly retention deletes terminal DBOS workflows older than this | no |
| `RUNTIME_RUN_RETENTION_DAYS` | `apps/runtime/src/shared/config.ts:527` | worker | int 30..3650, 365 | hourly retention deletes ended Run projection rows older than this | no |
| `RUNTIME_EXERCISED_LINES_THRESHOLD_PERCENT` | `apps/runtime/src/shared/config.ts:528` | worker (the API shows `API_RUNTIME_EXERCISED_LINES_THRESHOLD_PERCENT`) | int 0..100, 50 | share of measured changed lines a green Run must run to stay green; 0 never downgrades | no |
| `RUNTIME_SETUP_AUTHOR_REPAIRS` | `apps/runtime/src/shared/config.ts:421` | worker | int 0..5, 3 | times a setup rewrites Kody recipe after a failed boot; 0 turns it off | no |
| `RUNTIME_SETUP_DEV_SHA` | `apps/runtime/src/shared/config.ts:418` | worker | string, unset | dev override of the commit a setup builds | never in production |
| `RUNTIME_SETUP_EXPOSE` | `apps/runtime/src/shared/config.ts:419` | worker | JSON string, unset | dev override of the exposed services | never in production |
| `RUNTIME_SETUP_HEALTH_PATH` | `apps/runtime/src/shared/config.ts:420` | worker | string, unset | dev override of the health path | never in production |
| `RUNTIME_ENV_SESSION_PORT` | `apps/runtime/src/shared/config.ts:548` | worker | int >= 1, unset = off | env-session listener the API /mcp/env tools call | if /mcp/env is used |
| `RUNTIME_ADMISSION_GLOBAL_WAITING` | `apps/runtime/src/shared/config.ts:499` | worker | int 1..10000, 1000 | durable admission: waiting requests across the app | no |
| `RUNTIME_ADMISSION_ORG_WAITING` | `apps/runtime/src/shared/config.ts:500` | worker | int 1..10000, 100 | durable admission: waiting requests per org | no |
| `RUNTIME_ADMISSION_MAX_ATTEMPTS` | `apps/runtime/src/shared/config.ts:503` | worker | int 1..3600, ceil(`RUNTIME_QUEUE_TIMEOUT_MS` / `RUNTIME_ADMISSION_RETRY_MS`) capped at 3600 (1440 at the defaults) | durable admission: attempts per request; the default lasts the queue budget (a fixed 360 ran out at 30 min) | no |
| `RUNTIME_ADMISSION_MAX_PAYLOAD_BYTES` | `apps/runtime/src/shared/config.ts:504` | worker | int 1024..64MiB, contract default | durable admission: payload size cap | no |
| `RUNTIME_ADMISSION_GLOBAL_BACKLOG_BYTES` | `apps/runtime/src/shared/config.ts:505` | worker | int 1024..1GiB, contract default | durable admission: backlog bytes, app | no |
| `RUNTIME_ADMISSION_ORG_BACKLOG_BYTES` | `apps/runtime/src/shared/config.ts:506` | worker | int 1024..1GiB, contract default | durable admission: backlog bytes, per org | no |
| `RUNTIME_ADMISSION_ATTEMPT_CONCURRENCY` | `apps/runtime/src/shared/config.ts:507` | worker | int 1..128, 8 | durable admission: concurrent attempts | no |
| `RUNTIME_ADMISSION_ATTEMPT_ORG_CONCURRENCY` | `apps/runtime/src/shared/config.ts:508` | worker | int 1..16, 1 | durable admission: concurrent attempts per org | no |
| `RUNTIME_ADMISSION_RETRY_MS` | `apps/runtime/src/shared/config.ts:510` | worker | int 100..60000, 5000 | durable admission: retry delay | no |
| `RUNTIME_ADMISSION_LEASE_MS` | `apps/runtime/src/shared/config.ts:511` | worker | int 30000..120000, 30000 | durable admission: attempt lease | no |
| `RUNTIME_EVIDENCE_S3_BUCKET` | `libs/runtime/contracts/evidence-s3.ts:85` | worker (s3 store; the API reads `API_RUNTIME_EVIDENCE_S3_BUCKET`) | string, none | bucket name; missing stops the boot | yes with s3 |
| `RUNTIME_EVIDENCE_S3_REGION` | `libs/runtime/contracts/evidence-s3.ts:87` | worker (s3 store; the API reads `API_RUNTIME_EVIDENCE_S3_REGION`) | string, us-east-1 | bucket region | yes with s3 outside us-east-1 |
| `RUNTIME_EVIDENCE_S3_ACCESS_KEY_ID` | `libs/runtime/contracts/evidence-s3.ts:89` | worker (s3 store; the API reads `API_RUNTIME_EVIDENCE_S3_ACCESS_KEY_ID`) | string (secret, never log) | static credential; with it and the secret unset, an ECS task signs with its IAM role (`AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`, `libs/runtime/contracts/container-credentials.ts`), read at boot and refreshed 15 minutes before expiry; neither stops the boot | yes with s3 outside a container with a role |
| `RUNTIME_EVIDENCE_S3_SECRET_ACCESS_KEY` | `libs/runtime/contracts/evidence-s3.ts:90` | worker (s3 store; the API reads `API_RUNTIME_EVIDENCE_S3_SECRET_ACCESS_KEY`) | string (secret, never log) | with the key id; both unset uses the task role (row above) | yes with s3 outside a container with a role |
| `RUNTIME_EVIDENCE_S3_SESSION_TOKEN` | `libs/runtime/contracts/evidence-s3.ts:117` | worker (s3 store; the API reads `API_RUNTIME_EVIDENCE_S3_SESSION_TOKEN`) | string (secret, never log), unset | optional session token | no |
| `RUNTIME_EVIDENCE_S3_INSTANCE_ROLE` | `libs/runtime/contracts/evidence-s3.ts:91` | worker (s3 store; the API reads `API_RUNTIME_EVIDENCE_S3_INSTANCE_ROLE`) | boolean, unset | with no static key, sign with the EC2 instance role's credentials (IMDSv2, `instanceRoleCredentials` in `libs/runtime/contracts/container-credentials.ts`), read at boot and refreshed 15 minutes before expiry: a VM (the dev stack) signs like an ECS task in prod. Opt-in only, since on ECS on EC2 the instance role is the host's; refused together with a static key | no |
| `RUNTIME_EVIDENCE_S3_ENDPOINT` | `libs/runtime/contracts/evidence-s3.ts:103` | worker (s3 store; the API reads `API_RUNTIME_EVIDENCE_S3_ENDPOINT`) | url, https://s3.<region>.amazonaws.com | server-side endpoint (S3-compatible stores) | if not AWS S3 |
| `RUNTIME_EVIDENCE_S3_PUBLIC_ENDPOINT` | `libs/runtime/contracts/evidence-s3.ts:104` | worker (s3 store; the API reads `API_RUNTIME_EVIDENCE_S3_PUBLIC_ENDPOINT`) | url, = endpoint | endpoint cells and browsers reach (presigned URLs) | if endpoint is private |
| `RUNTIME_EVIDENCE_S3_PREFIX` | `libs/runtime/contracts/evidence-s3.ts:106` | worker (s3 store; the API reads `API_RUNTIME_EVIDENCE_S3_PREFIX`) | string, empty | key prefix, segments of A-Za-z0-9_.- | no |
| `RUNTIME_EVIDENCE_S3_FORCE_PATH_STYLE` | `libs/runtime/contracts/evidence-s3.ts:109` | worker (s3 store; the API reads `API_RUNTIME_EVIDENCE_S3_FORCE_PATH_STYLE`) | 1\|true, off | path-style addressing | if MinIO-like store |

### Fleet (`apps/runtime/src/fleet`)

Fleet also reads the hub and worker variables marked "fleet" above. 12 fleet-only variables.

| Variable | Where | Reads | Type / default | Effect | Must set? |
|---|---|---|---|---|---|
| `RUNTIME_FLEET_HOST_ALLOW` | `apps/runtime/src/shared/config.ts:platformHostsOf` | fleet | host names, comma separated, at most 20; default empty | added to every agent37 host's network policy on top of the pool's list (the S3 evidence bucket); a scheme, port or path is refused at start. Every bucket shares S3's addresses: if agent37 matches addresses, the host can reach any bucket (claims still go through the cell's egress proxy, which does not get this list). Unmeasured: `EVIDENCE_HOST=<host> network-check.sh` checks it | yes with `RUNTIME_EVIDENCE_STORE=s3` and a pool with `network.allow` |
| `RUNTIME_FLEET_HUB_PUBLIC_URL` | `apps/runtime/src/shared/config.ts:602` | fleet | https://host:port; dev: https://localhost:<hub port> | URL new hosts register at; required in production | yes |
| `RUNTIME_FLEET_INSTALLATION` | `apps/runtime/src/shared/config.ts:605` | fleet | slug <= 63 chars; dev: dev-<hash> | tag on every host of this installation; the orphan pass lists and destroys by it | yes in production |
| `RUNTIME_FLEET_SYSTEM_DATABASE_URL` | `apps/runtime/src/shared/config.ts:611` | fleet | url, RUNTIME_DATABASE_URL name + _fleet | fleet own DBOS system database; must differ from the Runtime DB | no |
| `RUNTIME_FLEET_RECONCILE_MS` | `apps/runtime/src/shared/config.ts:625` | fleet | int 1000..300000, 15000 | reconcile loop interval; a demand no pass has seen starts one within 1 s (`DEMAND_POLL_MS`) | no |
| `RUNTIME_FLEET_ORG_MIN_HOSTS` | `apps/runtime/src/shared/config.ts:656` | fleet | int 1..1000, 1 | fair share of a perRun pool across organizations (`reconcile.ts` `fairOrder`): when two or more orgs wait for room in one pass, each org first gets up to `max(this, floor((hosts the pool holds + room) / orgs with open demand))` counting the hosts it already holds, oldest first; the room left then goes to anyone, so one org alone still gets the whole pool. Room order is always Run sides, then setups, then suite shards. Raising it weakens the share (a value at or above the pool's ceiling turns it off) | tune |
| `RUNTIME_FLEET_TEMPLATE_MAX_AGE_DAYS` | `apps/runtime/src/shared/config.ts:627` | fleet | int 0..3650, 14 | rebuild a ready template older than this though inputs did not change; 0 turns the bound off | tune (stale template = cold PR builds) |
| `RUNTIME_FLEET_TEMPLATE_MAX_MAIN_COMMITS` | `apps/runtime/src/shared/config.ts:628` | fleet | int 0..100000, 100 | rebuild a ready template this many main commits behind; 0 turns it off | tune |
| `RUNTIME_AGENT37_API_KEY` | `apps/runtime/src/shared/config.ts:622` | fleet | string (secret, never log), unset | agent37 credential; absent: no agent37 pool is scalable; set: agent37 builds the environment templates | yes for agent37 pools |
| `RUNTIME_AGENT37_API_URL` | `apps/runtime/src/shared/config.ts:648` | fleet | url, https://api.agent37.com | agent37 Sandbox API base | no |
| `RUNTIME_AGENT37_EXEC_URL` | `apps/runtime/src/shared/config.ts:649` | fleet | url, https://sandbox.agent37.app | agent37 exec plane | no |
| `RUNTIME_AGENT37_INSTANCE_DOMAIN` | `apps/runtime/src/shared/config.ts:650` | fleet | domain, agent37.app | instance URLs the dead-man touch hits | no |
| `RUNTIME_FLEET_FAKE_PROVIDER` | `apps/runtime/src/shared/config.ts:608` | fleet, fleet apply | 0\|1, 0 | in-process fake provider and fake pools; refused in production | never in production |
| `RUNTIME_FLEET_POOLS` | `apps/runtime/src/shared/config.ts:749` | fleet apply | YAML documents separated by `---` (JSON accepted), unset | the `HostClass` and `HostPool` documents `runtime-fleet apply` writes when it gets no `-f` (an image with no pool files, e.g. an ECS one-off task fed from a secret); same parser and schema as files, errors name `RUNTIME_FLEET_POOLS#<n>`; `-f` wins when both are given; neither: refused with the usage; content never printed | yes where pools are not files (Kodus Cloud ECS) |

### Preview edge (`apps/runtime/src/edge`)

12 variables; the edge also reads `RUNTIME_DATABASE_URL`, `RUNTIME_REPLICA_ID`, `RUNTIME_METRICS_PORT`, `RUNTIME_PREVIEW_DOMAIN` and `RUNTIME_TLS_CA` (above).

| Variable | Where | Reads | Type / default | Effect | Must set? |
|---|---|---|---|---|---|
| `RUNTIME_PREVIEW_APP_URL` | `apps/runtime/src/shared/config.ts:733` | edge | url | web app origin for links back and the same-site check | yes (edge) |
| `RUNTIME_PREVIEW_ALLOW_SAME_SITE` | `apps/runtime/src/shared/config.ts:740` | edge | true, unset | accept a preview domain on the same site as the app (cookie risk) | never |
| `RUNTIME_PREVIEW_TLS_UPSTREAM` | `apps/runtime/src/shared/config.ts:743` | edge | 1, unset | plain HTTP browser listener behind a TLS-terminating balancer | if behind LB |
| `RUNTIME_PREVIEW_TLS_CERT` | `apps/runtime/src/shared/config.ts:744` | edge | file path | wildcard certificate; required unless TLS_UPSTREAM=1 | yes (edge) |
| `RUNTIME_PREVIEW_TLS_KEY` | `apps/runtime/src/shared/config.ts:745` | edge | file path (secret, never log) | wildcard key | yes (edge) |
| `RUNTIME_PREVIEW_TUNNEL_TLS_CERT` | `apps/runtime/src/shared/config.ts:747` | edge | file path | tunnel listener certificate (mTLS against the cell CA) | yes (edge) |
| `RUNTIME_PREVIEW_TUNNEL_TLS_KEY` | `apps/runtime/src/shared/config.ts:748` | edge | file path (secret, never log) | tunnel listener key | yes (edge) |
| `RUNTIME_PREVIEW_GRANT_PUBLIC_KEY` | `apps/runtime/src/shared/config.ts:756` | edge | PEM, base64 PEM or base64 SPKI DER | verifies the API preview grants | yes (edge) |
| `RUNTIME_PREVIEW_EDGE_PORT` | `apps/runtime/src/shared/config.ts:757` | edge | int, 3430 | browser listener port | no |
| `RUNTIME_PREVIEW_TUNNEL_PORT` | `apps/runtime/src/shared/config.ts:760` | edge | int, 3431 | tunnel listener port | no |
| `RUNTIME_PREVIEW_EDGE_INTERNAL_URL` | `apps/runtime/src/shared/config.ts:716` | edge | http(s) origin, unset = one replica | this replica listener as the others reach it | if several replicas |
| `RUNTIME_PREVIEW_SESSION_REVALIDATE_MINUTES` | `apps/runtime/src/shared/config.ts:763` | edge | int 1..720, 15 | a session older than this goes back to the app for a fresh grant | no |

### Observability (`OTEL_*`)

4 variables; only the standard OTEL names are read (`shared/observability/otel.ts:19` header). `RUNTIME_METRICS_PORT` (above) opens the Prometheus listener.

| Variable | Where | Reads | Type / default | Effect | Must set? |
|---|---|---|---|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `apps/runtime/src/shared/observability/otel.ts:25` | hub, worker, fleet, edge (cell: telemetry.go) | url, unset | traces over OTLP/HTTP when set; none otherwise | yes (no traces otherwise) |
| `OTEL_TRACES_EXPORTER` | `apps/runtime/src/shared/observability/otel.ts:29` | hub, worker, fleet, edge | console, unset | also print spans to console (redacted) | no |
| `OTEL_SERVICE_NAME` | `apps/runtime/src/shared/observability/resource.ts:77` | hub, worker, fleet, edge (cell too) | string, per process | overrides service.name | no |
| `OTEL_RESOURCE_ATTRIBUTES` | `apps/runtime/src/shared/observability/resource.ts:75` | hub, worker, fleet, edge | k=v csv | extra resource attributes | no |

## Product side (API and product worker)

Read by the product API and worker (`libs/runtime/api`, `libs/runtime-publish`, `libs/sandbox`, `libs/platform`, `apps/api`, `apps/worker`): every Runtime variable of the product backend is `API_RUNTIME_*`. A setting the control plane also reads is its own `RUNTIME_*` variable there, with the same default, and both must hold the same value (rows above name the pair). 74 variables: 70 `API_RUNTIME_*` (the six cron schedules included), `API_FRONTEND_URL`, `API_URL` and the two compose-only `RUNTIME_OPENBAO_*` of the `runtime-openbao` service.

| Variable | Where | Reads | Type / default | Effect | Must set? |
|---|---|---|---|---|---|
| `API_RUNTIME_ENABLED` | `libs/runtime-publish/runtime-feature.ts:11` | product worker, API crons and controllers | true\|false\|1\|0; unset follows API_RUNTIME_RUN_TOKEN_SECRET | whether the product runs Kody Runtime: publish and trigger consumers, outbox rows; off costs nothing | yes (or set the token secret) |
| `API_RUNTIME_RUN_TOKEN_SECRET` | `libs/runtime/api/infrastructure/runtime-api.config.ts:65` | API, product worker | string (secret, never log), unset | signs Run tokens; unset: no Run can be enqueued and API_RUNTIME_ENABLED defaults to off; dev value refused in production | YES |
| `API_RUNTIME_EVIDENCE_SIGNING_SECRET` | `libs/runtime/api/infrastructure/runtime-api.config.ts:66` | API | string (secret, never log) | signs evidence read URLs; same value as the worker | yes |
| `API_RUNTIME_EVIDENCE_BASE_URL` | `libs/runtime/api/infrastructure/runtime-api.config.ts:72` | API | url, unset | base of evidence URLs the API issues | yes if evidence is shown |
| `API_RUNTIME_EVIDENCE_SERVER_URL` | `libs/runtime/api/infrastructure/runtime-api.config.ts:73` | API | url, unset (reads `API_RUNTIME_EVIDENCE_BASE_URL`) | origin the API reads the file store's evidence server on, server side (image bytes of a PR comment); set when browsers and the API reach the worker at different addresses | if file store and the base URL is not reachable from the API |
| `API_RUNTIME_EVIDENCE_URL_TTL_SECONDS` | `libs/runtime/api/infrastructure/runtime-api.config.ts:74` | API | int >= 1, 300 (max 300) | lifetime of a signed evidence URL | no |
| `API_RUNTIME_A2A_BASE_URL` | `libs/runtime/api/infrastructure/runtime-api.config.ts:69` | API | url, unset | A2A base URL | no |
| `API_RUNTIME_LLM_MAX_TOKENS_PER_RUN` | `libs/runtime/api/infrastructure/runtime-api.config.ts:79` | API and product worker (it writes the limit into the Run it asks for, and the lower of the two holds: set both) | int >= 1, API_RUNTIME_MAX_TOKENS_PER_RUN, else no limit | LLM gateway budget per Run | no |
| `API_RUNTIME_LLM_MAX_TOKENS_PER_PR` | `libs/runtime/api/infrastructure/runtime-api.config.ts:80` | API | int >= 1, unset = no limit | LLM budget per pull request | no |
| `API_RUNTIME_LLM_MAX_TOKENS_PER_ORG_DAY` | `libs/runtime/api/infrastructure/runtime-api.config.ts:106` | API | int >= 0; unset, blank or 0 = no day limit; malformed or negative = 5,000,000 and one error at start (`org-day-default.ts`) | LLM budget per org per UTC day for an org that set no `tokenBudgetPerDay` of its own; Settings shows it as the deployment's default. An org's own value applies exactly, above or below it | tune |
| `API_RUNTIME_LLM_MAX_TOKENS_PER_SETUP` | `libs/runtime/api/infrastructure/runtime-api.config.ts:84` | API | int >= 1, 1600000 | LLM budget per environment setup (recipe author up to 3 runs) | tune |
| `API_RUNTIME_LLM_MAX_TOKENS_PER_FORK_DAY` | `libs/runtime/api/infrastructure/runtime-api.config.ts:111` | API | int >= 1, unset = a quarter of the org's day that applies (its `tokenBudgetPerDay`, else `API_RUNTIME_LLM_MAX_TOKENS_PER_ORG_DAY`), never above it; no limit when the org has none. Whether a fork's PR runs at all is the environment's own setting (skip, ask for an approval, run) | LLM budget every fork Run of an org shares per UTC day (`fork-policy.ts` `forkDayLimit`; counter `org-day/<org>/<day>/fork`); its refusal reports `fork_day` | tune |
| `API_RUNTIME_POOL_MAX_SIZE` | `libs/runtime/api/infrastructure/runtime-api.config.ts:90` | API | int >= 0, 4 | ceiling of warm pool machines an admin may ask | no |
| `API_RUNTIME_POOL_DEFAULT_SIZE` | `libs/runtime/api/infrastructure/runtime-api.config.ts:91` | API | int >= 0, 0 (capped by max) | default warm pool size per environment; 0: off | if warm pools wanted |
| `API_RUNTIME_MACHINE_SIZE_MAX` | `libs/runtime/api/infrastructure/runtime-api.config.ts:95` | API | small\|medium\|large\|xlarge, xlarge | highest machine-size preset an org may pick (the plan). The installation bounds it again with the shape rule placement uses ("The machine size and the VM shape" below; written 2026-12-17, not proven live): a preset is offered and accepted only when a perRun pool the org may use runs its VM shape or a larger one (`runtime_host_pools` spec `hostClass.agent37.size`, `PRESET_OF_AGENT37_SIZE`) and that pool's account holds a Run's two VMs awake at once (`status.maxHosts` >= 2 or unknown); a preset that runs on a larger shape is offered with `machineSizeOffer.runsOn`; one nothing as large runs is refused on save (400, "X is not available here: no machine of that size or larger can run a Run.") and disabled on the Machine size card (`domain/machine-size-plan.ts` `servedPresetsOf`, `runsOnOf`, `RuntimeMachineCapacity`). No perRun pool, or one of unknown shape, or no `API_RUNTIME_DATABASE_READ_URL`, or a failed read: only this value bounds it | no |
| `API_RUNTIME_REVISION_COMMANDS` | `libs/runtime/api/infrastructure/runtime-api.config.ts` | API and product worker | true, off | enable Git recipes, merge checkouts and manual CI metadata after all Runtime workers have upgraded | no |
| `API_RUNTIME_SUITE_CI` | `libs/runtime/api/infrastructure/runtime-api.config.ts:95` | API | true, unset | the PR own events ask for the repository e2e suite (CI mode); per-environment suiteCi overrides it | no |
| `API_RUNTIME_ONCALL_USER_IDS` | `libs/runtime/api/infrastructure/runtime-api.config.ts:96` | API | csv, empty | Kodus on-call users: may use global stop and managed-cell routes | no |
| `API_RUNTIME_EGRESS_DENYLIST` | `libs/runtime/api/infrastructure/runtime-api.config.ts:100` | API | csv, empty | extra denylist entries on top of the Kodus default; refused for secret hosts and egress approvals | no |
| `API_RUNTIME_STREAM_LONG_POLL_MS` | `libs/runtime/api/infrastructure/runtime-api.config.ts:101` | API | int >= 1, 20000 | Run stream long-poll window | no |
| `API_RUNTIME_STREAM_POLL_INTERVAL_MS` | `libs/runtime/api/infrastructure/runtime-api.config.ts:102` | API | int >= 1, 500 | Run stream poll interval | no |
| `API_RUNTIME_PREVIEW_GRANT_PRIVATE_KEY` | `libs/runtime/api/infrastructure/runtime-api.config.ts:104` | API | PKCS8 PEM or base64 (secret, never log) | signs preview grants the edge verifies | if previews |
| `API_RUNTIME_PREVIEW_PUBLIC_PORT` | `libs/runtime/api/infrastructure/runtime-api.config.ts:108` | API | int 2..5 digits, unset | dev only: port of a local preview edge | no |
| `API_RUNTIME_DATABASE_READ_URL` | `libs/runtime/api/infrastructure/runtime-api.config.ts:113` | API | url (secret, never log), unset | Runtime Postgres read-only URL; unset: cell reader answers 503 and egress reader reads nothing | YES |
| `API_RUNTIME_CELL_PRICES` | `libs/runtime/api/infrastructure/runtime-api.config.ts:114` | API | JSON {cellId: {instanceType, usdPerHour?, region?}}, {} | prices Kodus-managed cell hosts for the cost estimate; invalid prices nothing, never stops boot | no |
| `API_RUNTIME_MACHINE_USD_PER_GB_MINUTE` | `libs/runtime/api/infrastructure/runtime-api.config.ts:117` | API | number >= 0, 0 | usage report unit price; 0 prices nothing | no |
| `API_RUNTIME_MACHINE_USD_PER_VCPU_MINUTE` | `libs/runtime/api/infrastructure/runtime-api.config.ts:118` | API | number >= 0, 0 | usage report unit price; 0 prices nothing | no |
| `API_RUNTIME_PUSH_SETUP_DAILY_LIMIT` | `libs/runtime/api/infrastructure/runtime-api.config.ts:33` | API (default-branch push trigger) | int 0..1000, 12 | setups a default-branch push may start per environment per UTC day, at most one per 24 h / limit after the environment's latest setup (12: one every 2 h; the newest commit waits as pending and the drain cron asks for it); a recipe change is not held, nor is "Set up again"; 0 turns the push trigger off (template rebuild on push) | tune (12/day: the template is at most ~2 h behind a busy main) |
| `API_RUNTIME_E2E_REPAIR_ENVIRONMENTS` | `libs/runtime/api/infrastructure/runtime-api.config.ts` `loadE2eRepairConfig` | product worker | csv of `<organizationId>/<environmentId>`, unset (off); a bad entry is logged and left out | environments where Kody opens a pull request to repair an e2e test that always fails on main (e2e-suites.md section 20) | no |
| `API_RUNTIME_E2E_REPAIRS_PER_DAY` | same | product worker | int 1..20, 2 | repair attempts per environment per UTC day | no |
| `API_RUNTIME_WEBHOOK_RECONCILER_ENABLED` | `libs/runtime/api/infrastructure/runtime-api.config.ts:22` | API cron | true, off | recovers pull requests whose webhook was lost | yes (off: lost webhooks stay lost) |
| `API_RUNTIME_WEBHOOK_RECONCILER_WINDOW_MINUTES` | `libs/runtime/api/infrastructure/runtime-api.config.ts:23` | API cron | int 1..10080, 1440 | lookback window | no |
| `API_RUNTIME_WEBHOOK_RECONCILER_GRACE_MINUTES` | `libs/runtime/api/infrastructure/runtime-api.config.ts:24` | API cron | int 1..1440, 10 | a PR newer than this is left alone | no |
| `API_RUNTIME_WEBHOOK_RECONCILER_PER_ORG_PER_TICK` | `libs/runtime/api/infrastructure/runtime-api.config.ts:25` | API cron | int 1..50, 2 | runs requested per org per tick | no |
| `API_RUNTIME_WEBHOOK_RECONCILER_PER_TICK` | `libs/runtime/api/infrastructure/runtime-api.config.ts:26` | API cron | int 1..200, 10 | runs requested per tick | no |
| `API_RUNTIME_WEBHOOK_RECONCILER_REPOSITORIES_PER_TICK` | `libs/runtime/api/infrastructure/runtime-api.config.ts:27` | API cron | int 1..2000, 100 | repositories scanned per tick | no |
| `API_RUNTIME_OPENBAO_ADDR` | `libs/runtime/api/infrastructure/openbao-secret-vault.adapter.ts:52` | API | https origin, unset | OpenBao holding org secrets; unset: the screen says no store is configured | if org secrets |
| `API_RUNTIME_OPENBAO_MOUNT` | `libs/runtime/api/infrastructure/openbao-secret-vault.adapter.ts:61` | API | string, runtime-kv | KV v2 mount | no |
| `API_RUNTIME_OPENBAO_CA_FILE` | `libs/runtime/api/infrastructure/openbao-secret-vault.adapter.ts:63` | API | file path | CA of OpenBao certificate | if private CA |
| `API_RUNTIME_OPENBAO_ROLE_ID_FILE` | `libs/runtime/api/infrastructure/openbao-secret-vault.adapter.ts:58` | API | file path (secret file, never log) | AppRole role id | with ADDR |
| `API_RUNTIME_OPENBAO_SECRET_ID_FILE` | `libs/runtime/api/infrastructure/openbao-secret-vault.adapter.ts:59` | API | file path (secret file, never log) | AppRole secret id | with ADDR |
| `API_RUNTIME_OPENBAO_CLIENT_CERT_FILE` / `API_RUNTIME_OPENBAO_CLIENT_KEY_FILE` | `libs/runtime/api/infrastructure/openbao-secret-vault.adapter.ts:64` | API | file paths (key: secret, never log), unset | as the hub's: the client certificate presented to an OpenBao that requires one, read on each request; both or neither (the prod listener has `client_cert_required`: without them every call fails the handshake, `unreachable`) | if OpenBao runs `listener/mtls.hcl` (yes in production) |
| `RUNTIME_OPENBAO_OPS_ADMIN_CIDRS` | `docker-compose.dev.yml:1068` | the `runtime-openbao` service, as `BAO_OPS_ADMIN_CIDRS`, at its first start only | CIDR list, unset (any address) | where the break-glass `ops-admin` AppRole may log in from (`secret_id_bound_cidrs`, `token_bound_cidrs`, `docker/openbao/config/initialize.hcl`) | recommended in production |
| `RUNTIME_OPENBAO_LISTENER` | `docker-compose.dev.yml:1049` | the `runtime-openbao` service's start command | `tls` (default) or `mtls` | which `docker/openbao/listener/*.hcl` runs: `mtls` requires a client certificate of `client-ca.pem` on 8200 (the health listener on 127.0.0.1:8210 never does) | `mtls` wherever OpenBao is reachable beyond its private network |
| `API_RUNTIME_ENV_SESSION_URL` | `libs/runtime/api/infrastructure/http-env-session.client.ts:41` | API | url, unset | worker env-session listener the API calls for /mcp/env and previews | if /mcp/env is used |
| `API_RUNTIME_DEV_GIT_STUB_FILE` | `libs/runtime/api/infrastructure/dev-stub-git.adapter.ts:19` | API | file path, unset | dev stub for Git; refused in production | never in production |
| `API_FRONTEND_URL` | `libs/runtime/api/infrastructure/runtime-api.config.ts:38` | API, product worker | url | Kodus address for links in what the API posts on a PR (not Runtime-specific) | yes (links) |
| `API_URL` | `libs/runtime-publish/runtime-publish.module.ts` | product worker | url, unset | public API address the PR comment's screenshot links point to (`/runtime/public/evidence/:token`, docs/runtime/evidence-images.md); unset: the comment has no images and the module warns at boot (not Runtime-specific: SSO uses it too) | yes (screenshots) |
| `API_RUNTIME_SECRET_SEAL_KEY` | `libs/runtime/api/infrastructure/runtime-api.config.ts:103` | API, product worker, sandbox provider | key (secret, never log), unset | seals the repo and Run tokens the product hands the Runtime; same key as the worker's `RUNTIME_SECRET_SEAL_KEY`; unset: nothing that carries a token is enqueued | yes |
| `API_RUNTIME_PRODUCTION_IMAGE` | `libs/runtime/api/infrastructure/runtime-api.config.ts:64` | API, product worker | 1, unset (NODE_ENV=production also counts) | production checks: dev secrets refused, the dev PAT download off | no (NODE_ENV=production) |
| `API_RUNTIME_MAX_TOKENS_PER_RUN` | `libs/runtime/api/infrastructure/runtime-api.config.ts:79` | API | int >= 1, unset = no limit | read when `API_RUNTIME_LLM_MAX_TOKENS_PER_RUN` is unset | no |
| `API_RUNTIME_EVIDENCE_STORE` | `libs/runtime/api/infrastructure/runtime-api.config.ts:67` | API | file \| s3, file | file: URLs of the worker's evidence server; s3: presigned GETs of the bucket; same as the worker's `RUNTIME_EVIDENCE_STORE` | yes with s3 |
| `API_RUNTIME_PREVIEW_DOMAIN` | `libs/runtime/api/infrastructure/runtime-api.config.ts:106` | API | bare DNS name, unset | the same domain as the Runtime's `RUNTIME_PREVIEW_DOMAIN`; unset: the product offers no preview | if previews |
| `API_RUNTIME_PREVIEW_DOMAIN` | `libs/runtime-publish/runtime-publish.module.ts:148` | product worker | bare DNS name, unset | the PR comment's preview line | if previews |
| `API_RUNTIME_STREAM_STORE` | `libs/runtime/api/infrastructure/runtime-api.config.ts:109` | API | file \| postgres, postgres | where the API reads the Run stream; same as the hub's `RUNTIME_STREAM_STORE` | no |
| `API_RUNTIME_STREAM_DIR` | `libs/runtime/api/infrastructure/runtime-api.config.ts:111` | API | path, unset | file stream directory; with postgres read only for Runs written before the switch | no |
| `API_RUNTIME_MACHINE_MINUTES_PER_ORG_DAY` | `libs/runtime/api/infrastructure/runtime-api.config.ts:121` | API | int >= 0, 10000 | only shown (the org's default); the hub enforces `RUNTIME_MACHINE_MINUTES_PER_ORG_DAY`, set both to the same value | with the hub's |
| `API_RUNTIME_EXERCISED_LINES_THRESHOLD_PERCENT` | `libs/runtime/api/infrastructure/runtime-api.config.ts:123` | API | int 0..100, 50 | only shown (the org's default); the worker applies `RUNTIME_EXERCISED_LINES_THRESHOLD_PERCENT`, set both to the same value | with the worker's |
| `API_RUNTIME_EVIDENCE_S3_BUCKET` | `libs/runtime/contracts/evidence-s3.ts:85` (prefix `API_RUNTIME_`) | API (s3 store) | string, none | bucket name; missing stops the boot | yes with s3 |
| `API_RUNTIME_EVIDENCE_S3_REGION` | `libs/runtime/contracts/evidence-s3.ts:87` (prefix `API_RUNTIME_`) | API (s3 store) | string, us-east-1 | bucket region | yes with s3 outside us-east-1 |
| `API_RUNTIME_EVIDENCE_S3_ACCESS_KEY_ID` | `libs/runtime/contracts/evidence-s3.ts:89` (prefix `API_RUNTIME_`) | API (s3 store) | string (secret, never log) | static credential (GetObject only is enough); with it and the secret unset, an ECS task signs with its role | yes with s3 outside a container with a role |
| `API_RUNTIME_EVIDENCE_S3_SECRET_ACCESS_KEY` | `libs/runtime/contracts/evidence-s3.ts:90` (prefix `API_RUNTIME_`) | API (s3 store) | string (secret, never log) | with the key id | yes with s3 outside a container with a role |
| `API_RUNTIME_EVIDENCE_S3_SESSION_TOKEN` | `libs/runtime/contracts/evidence-s3.ts:117` (prefix `API_RUNTIME_`) | API (s3 store) | string (secret, never log), unset | optional session token | no |
| `API_RUNTIME_EVIDENCE_S3_INSTANCE_ROLE` | `libs/runtime/contracts/evidence-s3.ts:91` (prefix `API_RUNTIME_`) | API (s3 store) | boolean, unset | with no static key, sign with the EC2 instance role | no |
| `API_RUNTIME_EVIDENCE_S3_ENDPOINT` | `libs/runtime/contracts/evidence-s3.ts:103` (prefix `API_RUNTIME_`) | API (s3 store) | url, https://s3.<region>.amazonaws.com | endpoint the API calls (its server-side reads) | if not AWS S3 |
| `API_RUNTIME_EVIDENCE_S3_PUBLIC_ENDPOINT` | `libs/runtime/contracts/evidence-s3.ts:104` (prefix `API_RUNTIME_`) | API (s3 store) | url, = endpoint | endpoint the browser reaches (presigned URLs) | if endpoint is private |
| `API_RUNTIME_EVIDENCE_S3_PREFIX` | `libs/runtime/contracts/evidence-s3.ts:106` (prefix `API_RUNTIME_`) | API (s3 store) | string, empty | key prefix; the worker's value | no |
| `API_RUNTIME_EVIDENCE_S3_FORCE_PATH_STYLE` | `libs/runtime/contracts/evidence-s3.ts:109` (prefix `API_RUNTIME_`) | API (s3 store) | 1\|true, off | path-style addressing | if MinIO-like store |
| `API_RUNTIME_SANDBOX_URL` | `libs/sandbox/infrastructure/providers/runtime-sandbox.service.ts:418` | API, product worker (runtime sandbox provider) | url, unset (falls to `API_RUNTIME_ENV_SESSION_URL`) | the runtime-worker listener the code sandbox calls | if SANDBOX_PROVIDER=runtime |
| `API_RUNTIME_DEV_ALLOW_PAT_DOWNLOAD` | `libs/platform/infrastructure/adapters/services/github/repository-download-token.ts:112` | API, product worker | true, unset (`docker-compose.dev.yml` defaults it to `true` on kodus-api and worker, so local dev keeps the PAT path) | dev only: a PAT-connected GitHub org hands the cell its raw PAT (a `-dev` cell takes it); unset or false, a PAT org gets a source ticket and the product streams the tarball. Refused whatever its value when `NODE_ENV=production`, `API_RUNTIME_PRODUCTION_IMAGE=1` or `API_CLOUD_MODE=true` | never in production; set `false` locally to exercise the source-ticket path |
| `API_RUNTIME_EXTERNAL_MAINTENANCE_ENABLED` | `apps/worker/src/runtime-external-maintenance/maintenance.cron.ts:42` | product worker | true\|1, off | external executable-finding task maintenance (needs the Runtime on and the code-review role) | no |
| `API_RUNTIME_CRON_WEBHOOK_RECONCILER` | `libs/runtime/api/infrastructure/runtime-cron-schedules.ts:18` | API cron | cron expr, */10 * * * * | webhook reconciler tick | no |
| `API_RUNTIME_CRON_PRODUCT_RETENTION` | `libs/runtime/api/infrastructure/runtime-cron-schedules.ts:19` | API cron | cron expr, */10 * * * * | product retention tick | no |
| `API_RUNTIME_CRON_PR_SESSION_SWEEP` | `libs/runtime/api/infrastructure/runtime-cron-schedules.ts:20` | API cron | cron expr, */30 * * * * | PR session sweep | no |
| `API_RUNTIME_CRON_POOL_SCHEDULER` | `libs/runtime/api/infrastructure/runtime-cron-schedules.ts:21` | API cron | cron expr, */5 * * * * | warm-pool scheduler | no |
| `API_RUNTIME_CRON_PUBLICATION_REDRIVE` | `libs/runtime/api/infrastructure/runtime-cron-schedules.ts:22` | API cron | cron expr, * * * * * | redrive of unpublished results | no |
| `API_RUNTIME_CRON_PUSH_SETUP_DRAIN` | `libs/runtime/api/infrastructure/runtime-cron-schedules.ts:23` | API cron | cron expr, */2 * * * * | setups a default-branch push held back while another setup ran | no |
| `API_RUNTIME_CRON_E2E_REPAIR` | `libs/runtime/api/infrastructure/runtime-cron-schedules.ts` | product worker cron | cron expr, */10 * * * * | one e2e repair attempt, and what the open repairs proved; does nothing while no environment opted in | no |

## Pool YAML (`runtime-fleet apply -f pool.yaml`)

Applied with `runtime-fleet apply -f <file|dir> [-f ...] [--dry-run]` (`apps/runtime/src/fleet/fleet-command.ts:14`, parser `apps/runtime/src/fleet/pool-apply.ts`). A file set is applied whole or not at all. Each document is `kind: HostPool` or `kind: HostClass`; a pool may name its class by string. Strict objects: unknown keys are refused. Apply never deletes a pool a file no longer names and never touches status or cordon.

| Key | Where | Type / default | Effect | Must set? |
|---|---|---|---|---|
| `kind` | `libs/runtime/fleet/pool.ts:80` | `HostPool` | document kind | yes |
| `name` | `pool.ts:81` | slug, max 63 | pool name | yes |
| `scope` | `pool.ts:82` | `kodus` or `org:<organizationId>` | which orgs the pool serves | yes |
| `provider` | `pool.ts:83` | static, fake, agent37, aws, baremetal (only static, fake, agent37 have adapters, `pool-apply.ts` ADAPTED) | host provider; must equal the class provider | yes |
| `lifecycle` | `pool.ts:84` | perRun or pooled | perRun: one host per Run; pooled: long-lived shared hosts (a static pool cannot be perRun) | yes |
| `hostClass` | `pool.ts:85` | class name or inline HostClass | what only the provider reads | yes |
| `labels.region / residency / kvm / backend / isolation / arch / tenancy / cost` | `pool.ts:28-37` | closed enums, `{}` | placement and residency match; `isolation` and `backend` feed RUNTIME_ISOLATION_MINIMUM matching | if placement must discriminate |
| `weight` | `pool.ts:87` | int 0..1000, 0 | placement preference; not in the spec hash | no |
| `admission.allowOrgs` | `pool.ts:89` | 1..1000 org ids, absent = all the scope admits | restrict a pool to named orgs | optional; absent admits every org the product admits |
| `perRun.bootTimeoutSeconds` | `pool.ts` | int 60..1800, absent = 900 | how long the provider may take to report a per-run host running (create and boot); the token lives for this plus the registration window | tune per provider |
| `perRun.roomWaitSeconds` | `pool.ts` | int 0..3600, absent = 2100, clamped to 3600 minus `bootTimeoutSeconds` and `registrationTimeoutSeconds` (the hub caps the enrollment token at 1 h, and it is minted for this wait too) | how long a per-run host's create waits for room (provider account full: `instance_limit_reached`; provider has no machine: `capacity_unavailable`), counted from when the host is asked for; the Run waits in the queue meanwhile (phase `capacity`, up to RUNTIME_CAPACITY_WAIT_MAX_MS). Past it the host fails `provider_unavailable`, which the breaker does not count. 2100 ends after the Run's own 30 min wait; 900 is the boot window alone | raise for bursts, keep above RUNTIME_CAPACITY_WAIT_MAX_MS |
| `perRun.registrationTimeoutSeconds` | `pool.ts:92` | int 60..3600, 600 | how long a per-run host may take to register, counted from when the provider reports it running | tune |
| `perRun.repairAfterSeconds` | `pool.ts` | int 30..3600, below `registrationTimeoutSeconds`; absent = 360 (60% of a shorter timeout) | a running host whose cell has not registered by then gets one repair (failed units reset, cell started; a cell that logged `cell.failed` 3+ times fails `cell_crashloop` instead, not replaced); at the registration timeout it is replaced once (`host-providers.md` 7.0) | rarely |
| `perRun.maxRunMinutes` | `pool.ts:93` | int 5..1440, 120 | ceiling of one per-run host life | tune |
| `perRun.warm.perEnvironment` | `pool.ts:101` | int 1..4, absent = off | warm hosts kept per organization and environment, bound to no Run, made from the ready template; a Run binds one at once (`host-providers.md` 7.0.1). Each costs the host price while idle | when Run start latency matters |
| `perRun.warm.idleMinutes` | `pool.ts:102` | int 5..240, 30 | how long an unbound warm host waits before it is taken back; a pass that leaves demand waiting for room gives idle warm hosts back at once (`reconcile.ts` `reclaimWarm`) | tune |
| `perRun.warm.maxHosts` | `pool.ts:103` | int 1..50, 4 | most unbound warm hosts in the pool, whatever the environments; bounds the idle spend | tune |
| `perRun.spares.perEnvironment` | `pool.ts` | int 1..32, absent = off | stopped spare hosts per organization and environment, made from the ready template and stopped before they enroll; a Run's or suite shard's host resumes one (seconds) instead of creating (minutes in a burst), and destroys it after use (`host-providers.md` 7.0.2). Each bills only its disk while stopped (about $9/month at 100 GB) | when bursts wait for machines |
| `perRun.spares.maxHosts` / `idleHours` | `pool.ts` | int 1..100, 12 / int 1..168, 24 | most spares in the pool; environments whose Runs asked within `idleHours` keep spares, the others' are destroyed | tune |
| `perRun.keepBuildHost.maxHosts` | `pool.ts` | int 1..50, 4 (when `keepBuildHost` is set; absent = off) | template build hosts kept stopped in the pool, at most one per organization and environment; a build resumes its environment's host so Docker images and the BuildKit cache survive (`host-providers.md` 8.2.3). A stopped host bills no compute | when template builds are slow and cold |
| `perRun.ownHostPerSide` | `pool.ts` | bool, absent = false | no effect (written 2026-12-16, not proven live): every Run's base and PR get a host each on a perRun pool (`run:<org>/<run>/<side>`), since the environment's size is one VM; the field is kept so pool files that name it still apply | no |
| `perRun.keepBuildHost.idleDays` | `pool.ts` | int 1..13, 7 | how long an unused kept build host is kept before the sweep destroys it (a stopped agent37 VM bills only its disk) | tune |
| `health.maxConsecutiveFailures` | `pool.ts:108` | int 1..100, 3 | failures before a host is marked unhealthy | no |
| `capacity.min / max / warm / stopped` | `pool.ts:74,110` | ints; max <= 1000; min <= max; warm, stopped default 0 | pooled pool size; required for a pooled non-static pool | yes if pooled controlled |
| `imageStore.provider` | `libs/runtime/fleet/image-store.ts:22,33` | `oci-registry` or `fake` | shared image store of the pool; absent: claims build cold, no PR image or cache sharing. Not in the spec hash | YES for the build cache path (needs RUNTIME_IMAGE_STORE_SIGNING_KEY on the hub) |
| `imageStore.endpoint` | `image-store.ts:25` | https URL (http only for loopback) | the registry hosts reach; name its host, not an IP: a seeding setup's builder exports the build cache through the cell egress proxy, which refuses IP addresses, so with an IP every export fails (`build.cache.export.missing`) while PR images still push. `dev-up.sh` refuses an IP | with oci-registry |
| `imageStore.prefix` | `image-store.ts:27` | repo prefix, `kodus-ci` | first segments of every repository | no |
| `imageStore.service` | `image-store.ts:29` | string, `kodus-image-store` | registry `auth.token.service`, token audience | no |
| `imageStore.tokenTtlSeconds` | `image-store.ts:31` | int 60..900, 600 | credential life; expiry is the revocation | no |
| `price.usdPerHostHour / source` | `pool.ts:113` | number 0..100; list, contract or org | host price for cost reports | no |

HostClass (`pool.ts:60-68`): `provider` selects the shape; fields below.

| Key | Where | Type / default | Effect | Must set? |
|---|---|---|---|---|
| `fake.memoryMb` | `pool.ts:63` | int, 16384 | memory of a fake host (dev only; needs RUNTIME_FLEET_FAKE_PROVIDER=1, refused in production) | never in production |
| `agent37.size` | `pool.ts` | 4x8, 4x16, 4x32, 8x32 or 8x64 (vCPU x GB); `4x16` | agent37 VM shape of a Run host, and so the machine size the pool runs (4x8 S, 4x16 M, 8x32 L, 8x64 XL; a 4x32 pool still runs L, on 4 cores; `PRESET_OF_AGENT37_SIZE`) | tune |
| `agent37.type` | `pool.ts` | `vm` or `performance`; `vm` | agent37 instance type of every host of the class: `performance` holds the VM's cores for it alone, at 4x the default compute rate against `vm`'s 2.5x (1.6x `vm`'s price, the disk unchanged). Fixed for a VM's life, so its template and spares are made of the same type | when builds or suites are CPU bound |
| `agent37.diskGb` | `pool.ts` | int 20..100, 100 | the data disk (images, build state, the mirror): at least the base's own, at most agent37's 100 | tune |
| `agent37.region` | `pool.ts` | `us` or `eu`, `us` | where the VM runs | if residency matters |
| `agent37.ttlSeconds` | `pool.ts` | int 600..86400, 7200 | idle timeout after which agent37 puts the host to sleep; the fleet's `extend` touches the host's URL while it keeps the host. agent37 never deletes a running VM, so this is the dead-man | tune |
| `agent37.deleteAfterSleepSeconds` | `pool.ts` | int 3600..86400, 3600 | agent37 deletes a host this long after it sleeps, with no fleet alive | tune |
| `agent37.base` | `pool.ts` | `kodus-cell-<name>` template, absent | cell base a Run host starts from when its environment has no template; absent: such hosts have no base to start from | YES for agent37 pools |
| `agent37.network.allow` | `pool.ts` | 1..100 entries (domain, `*.domain`, IPv4, IPv4 CIDR; no IPv6), absent = open | agent37's own outbound policy on every host of the class, enforced outside the VM: these entries (hub, image store, git hosts) plus the Kodus recommended list while the org keeps it on and the environment's approved hosts, read when the host is made. A host whose list passes 100 is refused (`network_policy_too_long`), never made open. A second fence behind the cell's proxy. An approval given during a Run reaches the proxy at once, this host's policy only on its next host (`proposal-host-boundaries.md` item 1). The class has no inbound setting | agent37 pools, for isolation |
| `aws`, `baremetal` | `pool.ts:66,67` | free-form record | shape reserved; the controller refuses these pools until the adapters exist | no |

### The machine size and the VM shape

Written 2026-12-17, not proven live. The environment's machine size IS an agent37 VM shape (S 4x8, M 4x16, L 8x32, XL 8x64). One rule, `shapeFor` over `runnableShapesOf` (`libs/runtime/contracts/machine-size.ts`), decides the shape a size runs on, and placement (`candidate-pools.ts` `shapeOfAsk`), the template trigger and rebuild pass (`template-trigger.ts` `shapedPools`) and the API's offer (`machine-size-plan.ts` `runsOnOf`) all read it:

1. The runnable shapes are those of the perRun pools the org may use (not cordoned) whose account holds a Run's two VMs awake at once (`status.maxHosts` >= 2, or unknown). A pool's momentary state (breaker open, start budget spent, base missing) does not change the shape, so an environment never moves away from its template because of it.
2. The size asked is the environment's (its setup's `machineSize`); none (a record written before sizes) is S.
3. Its own shape when it is runnable. Else the smallest larger runnable shape: an upsize, logged `placement.size_upsized` (`asked`, `runsOn`, `poolId`, ids) by the worker's and the hub's directories, and shown on the Machine size card as "Runs on L". The claim then gets that VM's whole grant (`sizeOnOwnHost`); the customer is billed for the size asked, which the worker sends as `contractedSize` and the hub keeps on the claim (`runtime_claims.machine_size`).
4. Never a smaller shape. Nothing as large runnable: the claim is refused `size_unavailable` before any host starts, the setup is blocked `resources`, and the card disables the size. A size saved earlier is never changed by this; it stays saved and says why it cannot run.
5. No perRun pool of a known shape (static cells, a fake pool, an org's own cells of unknown shape): any shape, as before shapes.

Rollout to prod (one 8x64 pool): S, M and L environments run on XL, said in the log and billed at their own size, until kodus-infra has a pool of each shape; then each moves to its own shape on its next setup, Run and template build, with no change here. The pool of each shape must hold a Run's two VMs (`maxHosts` >= 2) or that shape is not runnable.

Price (`MACHINE_SIZE_PRICING`), sold on `performance` machines only, so every Kodus Cloud pool sets `agent37.type: performance`; the customer is not offered another kind:

| Size | VM | US$ per VM-minute | Draw on the included minutes |
|---|---|---|---|
| S | 4x8 | 0.002 | 1x |
| M | 4x16 | 0.003 | 1.5x |
| L | 8x32 | 0.006 | 3x |
| XL | 8x64 | 0.010 | 5x |

A claim with no `machine_size` (recorded before migration 89, or a sandbox) counts at its exact catalog memory, else at S.

What a size really gets: a claim on its own VM asks the cell's whole grant (`sizeOnOwnHost`), and the cell grants the VM's `MemTotal` less its reserve (`apps/runtime-cell/cmd/cell/memory.go` `allocatableMemoryMB`, logged `memory.admission` with `reserveFrom`), not the nominal RAM. The Machine size card shows these numbers (`MACHINE_SIZE_USABLE_MEMORY_MB` in `libs/runtime/contracts/machine-size.ts`, mirrored in the web model and checked by its parity spec):

| Size | VM | Usable memory (cell's `maxClaimMemoryMb`) | Source |
|---|---|---|---|
| S | 4x8 | 5,751 MB (about 5.6 GB) | live cell, dev 2026-12-16 |
| M | 4x16 | 13,803 MB (about 13.5 GB) | live cell, dev 2026-12-16 |
| L | 8x32 | 29,729 MB (about 29 GB) | live 4x32 cell, dev 2026-12-16; an 8x32 one granted 29,953 MB on 2026-12-23 |
| XL | 8x64 | 60,000 MB (about 58.6 GB) | estimate (no 8x64 host has run); replace with the first live cell's figure |

The reserve: `-memory-reserve-mb` (default -1, auto) leaves the host what it already uses when the cell starts plus 1024 MB (`memoryHeadroomMB`); the fleet base passes a fixed `-memory-reserve-mb 1024` (`scripts/runtime/dev-agent37/base-setup.sh`, since 2026-12-07). The gap of 2.4 to 3.0 GB under nominal RAM is the guest's own loss (kernel, firmware, page tables: `MemTotal` is already below the VM's RAM) plus that reserve. The figures fit the auto reserve (about 1.2 GB in use at start plus 1024) better than the fixed one, so some live hosts may run a base built before the flag (unverified: `memory.admission`'s `reserveFrom` on a host says which). Either way the 1024 MB is the only policy part: Docker, the cell, the egress and mirror containers live in it, it does not grow with the VM, and it stays until a host's measured peak says less is safe.

## Per-org, per-repo and per-environment settings (database)

Stored in the product Postgres, written through the API (`apps/api/src/controllers/runtime/`). All take effect from the next Run, setup or claim round unless stated. "Deployment" means the env default in the control-plane tables.

| Setting | Route and where | Type / range / default | Effect | Must set? |
|---|---|---|---|---|
| `tokenBudgetPerDay` | PATCH `/runtime/settings`, `runtime.dto.ts:467`; store `libs/runtime/api/domain/ports.ts:868` | int 1..1e12 or null | the org's LLM tokens per UTC day, applied exactly, above or below any default. null: the deployment's `API_RUNTIME_LLM_MAX_TOKENS_PER_ORG_DAY` when set, else no day limit; GET answers it as `tokenBudgetPerDayDefault` (null: none), and Settings shows "No limit" or that default | no |
| `exercisedLinesThresholdPercent` | same | int 0..100 or null; null = deployment (50) | share of measured changed lines a green Run must run; below it the Run is partly tested; a Run already asked keeps its value | no |
| `machineUsdPerHostHour` | same | number > 0, <= 1000 (`run-cost.ts:65`) or null | prices machine time of the org own cells; null: not priced | no |
| `partlyTestedCheck` | same | action_required or neutral; null = action_required | conclusion of the check of a partly tested Run (neutral passes branch protection); not read when nothing is left to test, when only changes no request reaches are left (`unreachableOnly`, always neutral) or when the PR boot was egress-denied (always action_required) | decide per org |
| `minutesPerDay` | PATCH `/runtime/settings/machine-minutes`, `runtime-settings.controller.ts:72`, dto `:385` | int 1..14,400,000 or null | lowers the org daily machine minutes (never raises above RUNTIME_MACHINE_MINUTES_PER_ORG_DAY); null = deployment | no |
| `enabled` (previews) | PUT `/runtime/settings/preview`, `runtime-settings.controller.ts:51` (owner); defaults `libs/runtime/contracts/preview.ts:500` | bool, true | previews on, where the deployment has RUNTIME_PREVIEW_DOMAIN | no |
| `forks` (previews) | same | off, members; `off` (`contracts/preview.ts:480`) | previews for fork PRs | no |
| `idleMinutes` / `ceilingMinutes` | same | int 5..60 (15) / 30..120 (120) | preview idle stop; ceiling of one start | no |
| `monthlyMachineMinutes` | same | int 60..1,000,000 or null; null = no cap | org monthly preview machine minutes | no |
| repo `mode` | PUT `/runtime/settings/repositories/:repositoryId`, `runtime-settings.controller.ts:146`, dto `runtime.dto.ts:399`; `settings.use-cases.ts:40-57` | off, on_request, rules; default `off` | when the Runtime runs for the repo; leaving off creates the environment and asks a setup | YES per repo (off by default) |
| `runtimeEnabled` | Code Review → Routing → Review mode | boolean, unset by default | a repository override wins over the Global value. Off skips PR Runs. On uses the target environment’s trigger policy, with On request as the fallback. When unset, the existing environment policy applies. | no |
| repo `rules` | same | trigger rules array, `[]` | which PRs run in mode `rules` (`domain/trigger-rules.ts`) | with mode rules |
| repo `whoCanAsk` | same | maintainers, writers, anyone_in_org; `writers` | who may ask `@kody runtime` | no |
| repo `runOnAgentPullRequests` / `runOnNewPushes` | same | bool, false / false | run on agent-authored PRs; on every new push | no |
| env `machineSize` | PATCH `/runtime/environments/:id/settings`, `runtime-environments.controller.ts`, dto `runtime.dto.ts` | small (agent37 4x8), medium (4x16), large (8x32), xlarge (8x64) or null (`contracts/machine-size.ts`); null = S when anything runs S (on S or a larger shape); the host's own default only for an org with its own cells, when nothing runs S, or when nothing is known of the pools (`defaultMachineSize`) | the VM each side of a Run, each setup, template build and suite shard of the environment runs on, one VM each, billed per VM-minute of that size (written 2026-12-16, not proven live). Placement takes the perRun pool of that shape, or the smallest larger one while its own has none ("The machine size and the VM shape" above; written 2026-12-17, not proven live); the claim gets the cell's whole grant on its own VM (`sizeOnOwnHost`, `ticket.service.ts`), never the preset's nominal memory. A blocker card whose fix asks for a larger machine (`bump_machine`: a build or a service out of memory, services that declare more than the size) offers the next larger size offered as one click on the environment page, which saves it and so starts the setup on it (`machineSizeStepOf`, `blocker-card.tsx`); on the largest size offered it says so and the recipe fix is what is left (written 2026-12-17, not proven live). Offered only when a pool runs the shape or a larger one (see API_RUNTIME_MACHINE_SIZE_MAX); a size saved earlier that nothing as large runs blocks the setup with `resources` before any host starts; the template is per pool, so a new size builds a new template on the new pool, and the old shape's template is kept. Saving a new size on an environment set up before starts the setup on it at once (answer `machineSizeSetup`: `started`, or `in_flight` when a setup is already on its way, which is not doubled; written 2026-12-17, not proven live); Runs keep the last active setup's size (`run-requested.handler.ts`, `setup.machineSize`) until the new one is active, and the card shows both (`setup.servingMachineSize`) | tune for big builds |
| env `forkPullRequests` | same | skip, require_approval, run; `require_approval` (`contracts/enums.ts:264`) | what a fork PR does; `run` only in a single-repo environment | no |
| env `poolSize` | same | int >= 0 or null; null = API_RUNTIME_POOL_DEFAULT_SIZE (0), capped by API_RUNTIME_POOL_MAX_SIZE (4) | warm pool machines kept ready | tune |
| env `poolPolicy` | same | JSON (schedule, onPullRequest.idleMinutes, monthlyBudgetUsd) or null; null = ready all the time | when warm machines are kept (`domain/pool.ts`) | no |
| env `previewSecrets` | same | none, run; `none` | org secrets in this environment previews (owner only; never on fork PRs) | no |
| env `suiteCiPolicy` | PATCH environment settings | optional object or null | `merge: true` checks out GitHub's test merge. `workflow` reads positive pull request paths on the base or `paths` supplies an include list. Omit both to accept all files. | no |
| env `suiteCiEvents` | PATCH environment settings | nonempty unique array or null | null runs on `opened`, `reopened`, `ready_for_review`, `synchronize`. Add `approved` for GitHub approvals. Any selected event suffices. | no |
| env `scope` | POST `/runtime/environments` and PATCH `/runtime/environments/:id/settings`; `domain/environment-scope.ts` | `{paths, ignore?, diffMentions?}` or null; at most 50 paths, 50 ignore, 20 mentions, globs repo-relative, 256 chars; null = every PR | which PRs of the repository this environment's Proof and Proof Flows run on: a changed file (or a rename's old name) matching `paths` and not `ignore`, or a word of `diffMentions` on an added or removed line. A cut diff counts as in scope. Skipped PRs get `not_in_scope` (Proof) or `outside_scope` (suite). `@kody proof <name>` runs the named environment whatever its scope. An environment with a scope publishes under its own comment and check (`Kody Proof (<name>)`, `publishSlotOf`); the oldest unscoped one keeps the plain slot. The scope is read before the environment's setup and pool, so a PR outside it neither warms its machines nor hears that it is not ready. Several environments of one repository need distinct names (409). Proven on the dev stack 2026-12-19: two environments on one repository, each PR ran Proof and Proof Flows only in the environment its files hit, each published its own comment (`env=<key>` marker) and check | when one repository has several apps or variants |
| env `suiteCi` | same | bool or null; null = API_RUNTIME_SUITE_CI | run the e2e suite on PR events as a CI check | no |
| env `diagnosticHold` | same | bool | keep a failed default-branch setup alive until its hard TTL for the dev agent | no |
| egress `recommendedEnabled` | PUT `/runtime/egress/settings`, `runtime-org-admin.controller.ts:81` (owner), dto `runtime.dto.ts:84`; defaults `domain/ports.ts:1091` | bool, true | Kodus recommended egress list; off: installs from registries fail | no |
| egress `whoMayAdd` | same | owners, owners_and_repo_admins, nobody; `owners` | who may add a host to an environment | no |

## Recipe suite tuning (`suite:` in the recipe)

Optional keys of the recipe's `suite:` block (`libs/runtime/protocol/recipe.ts`, held to the cell's `internal/recipe/suite.go` by the recipe fixtures). Each one is applied only in a recipe committed in the repository or saved in Kodus (Cloud or Git configuration, origin `submitted`); in a recipe Kodus inferred or Kody wrote it is left to the engine (`suiteShardCeiling`, `suiteBatchOf`, applied by the worker's `suiteConfigOf` and the product's `declaredSuite` alike). Left out, everything is automatic. The cell never acts on them; `recipe-for-cell.ts` hands the cell the recipe without `fail_fast`, `batch` and a `shards` above 16, which a cell base built before this change refuses.

| Key | Range / default | Effect |
|---|---|---|
| `suite.shards` | 1..24 / automatic (up to 24, `RUNTIME_SUITE_MAX_HOSTS`, the pool and the org's fair share) | a ceiling on the hosts a run spreads over; the engine may use fewer |
| `suite.batch.specs` | 1..50 / automatic (`pullSize`, at least 8) | the most spec files one runner command takes; 1 runs each spec in its own command; also holds with nothing measured yet (an unmeasured spec then weighs nothing against the target) |
| `suite.batch.target` | 30s..30m / automatic (180 s, or the shard's share of the measured work) | about how much measured work one command takes; a spec longer than it still goes alone |
| `suite.fail_fast` | bool / true | false: the first pass never stops on a share of red specs in its first batch |
| `suite.timeout.spec`, `.shard`, `.total` | 1s..2h / none, 25 min, none | caps; the measured hints suggest `spec` and `shard` |

Coverage pulls, a late runner and a pull near the shard's cap still take one spec whatever `batch` says. With a recipe `batch` the deployment's short Cypress batches (`RUNTIME_SUITE_SHORT_CYPRESS_BATCHES`) are off for that suite.

## Claim ceilings

`HARD_EXPIRY_MINUTES` (`libs/runtime/environment/environment-runtime.ts`) is the only place a claim ceiling is written. It has three consequences, none of them hand-written:

1. Hub gate: `ceilingMinutesOf` (`apps/runtime/src/hub/claims/claim-deadlines.ts`) gives a consumer in `CLAIM_CEILING_FEATURE_GATES` its long ceiling only on a cell whose hello names the gate's feature (setup: `longSetup`), and `olderCellMinutes` to any other, including a cell whose features are not known yet.
2. Cell clamp: `apps/runtime-cell/internal/agent/acquire.go` `hardCeiling` reads the generated `protocol.ClaimHardCeilingMinutes` (`constants_gen.go`); a `hardExpiresAt` past the ceiling plus `ceilingClockSlack` (1 min) is nacked `ceiling_exceeded`, a passed one `ceiling_passed`.
3. Fallback: a consumer the cell's table does not name (one newer than the cell) gets `CLAIM_CEILING_FALLBACK_MINUTES` (45, `protocol.ClaimHardCeilingFallbackMinutes`), logged once per consumer value as `claim.ceiling_fallback`.

`dump-json-schema.ts --check` fails (blocking, in the `runtime-cell.yml` job that runs `go test`) when `constants_gen.go` is stale or edited by hand.

Rule: raising any ceiling needs a `CLAIM_CEILING_FEATURE_GATES` entry and a new hello feature (`CELL_FEATURES`, which the cell names once it enforces the new ceiling). `RELEASED_CELL_CEILINGS` is a snapshot of what the last released cell enforces; `claim-ceilings.spec.ts` fails a ceiling above it without a gate. Update the snapshot deliberately, in the edit that releases a cell carrying the raised ceiling.

## Constants on the critical path (change in code)

Not configurable at runtime; change in code and release. Where an env var overrides one, it is named. Go constants are the cell. 64 entries (grouped rows list several constants).

| Constant | Where | Value | Effect |
|---|---|---|---|
| `RETRY_DELAYS_MS` | `libs/runtime/api/infrastructure/openbao-secret-vault.adapter.ts:41` | 0.25, 0.5, 1, 2, 4, 8 s | the API resends a secret store request on a connection error, 5xx or 429 (the environment credential write, check-and-set 0, only when OpenBao never got it: no connection, 503, 429); then 503 and `runtime.secrets.vault_unavailable`. Request timeout 5 s (`timeoutMs`, same file:74; the hub's `claim-secret-tokens.ts:129`) |
| `CLAIM_TOKEN_RETRY_DELAYS_MS` | `apps/runtime/src/hub/claims/claim-secret-tokens.ts:88` | 0.25, 0.5, 1, 2, 4, 8 s | the hub resends a claim token request OpenBao never got (no connection, 503, 429); a token create that may have landed is never resent. Then `claim.secrets.token_unminted` (or the claim fails `secret_token_unminted` for an environment credential) |
| `REPORT_COMMENT_MAX_CHARS` | `libs/runtime-publish/domain/fit-comment.ts` | 30,000 characters | the product worker keeps a report comment under the smallest body a supported forge accepts (Bitbucket 32,768; GitHub 65,536): over it, the largest sections are cut from their end with a `Truncated: N more` line (the prompt's replay requests first), every finding stays listed, at least by its route, and a line says the comment was shortened and links the Run page |
| `SUITE_CHECK_SUMMARY_MAX_CHARS` | `libs/runtime-publish/domain/render-suite-check.ts` | 20,000 characters | the product worker keeps the summary of the suite's check under what a check run takes (GitHub: 65,535, taken from the Checks API docs, not fetched): over it, the newly failing tests of quarantined specs leave from the last one back with a line that counts them, and the PR selection line names its first 20 areas (`SUITE_SUMMARY_AREAS_SHORT`) |
| `QUEUE_TIMEOUT_MS` | `apps/runtime/src/worker/run/run-orchestrator.ts:109` | 30 min | fallback for a RunDeps without `queueTimeoutMs` (tests); the worker always passes RUNTIME_QUEUE_TIMEOUT_MS (default `DEFAULT_QUEUE_TIMEOUT_MS`, 2 h, `apps/runtime/src/shared/config.ts`) |
| `QUEUE_LINE_EVERY_MS` | `apps/runtime/src/worker/dbos/run-engine.service.ts` | 2 s | how often each replica releases the Runs queue line (also after every enqueue); one replica at a time (lock `runtime-worker/queue-line`). Non-durable path only |
| `QUEUE_WAIT_REWRITE_MS` | `apps/runtime/src/worker/dbos/run-engine.service.ts` | 60 s | a held Run's `queueWait` (the limit that keeps it queued, shown on the Run page) is written when it changes, and again after this long unchanged, since replicas take turns at the line. Non-durable path only |
| `SETUP_TURN_MAX_WAIT_MS` | `apps/runtime/src/worker/dbos/setup-turn.ts` | 3 h | how long a setup waits (`setup:turn`) for an earlier running setup of its environment, from its own workflow's creation; past it the setup ends blocked `setup:turn_timeout` (its workflow result and the `setup.turn_expired` log line) and boots nothing, without replacing the record of the earlier setup, whatever its state (its workflow still runs, and may still save what it learns). Same as the API's `SETUP_IN_FLIGHT_MAX_MS`, past which the product takes a new request, and the earlier setup's record keeps the request that yielded (`yieldedRequestedAt`), so the environment view shows that setup's state as the answer (`setupRecordAnswering`, `libs/runtime/api/domain/setup-in-flight.ts`) |
| `SETUP_SWEEP_BATCH`, `SETUP_STRANDED_GRACE_MS` | `apps/runtime/src/worker/dbos/run-engine.service.ts` | 50, 2 min | the maintenance sweep reads the workflows of at most 50 `setting_up` setup records per tick (oldest update first) and ends blocked those no workflow will end: `setup:orphaned` at once (PENDING or queued under a release no live worker runs; the workflow is cancelled first), `setup:cancelled`, `setup:failed`, `setup:lost` once the record went 2 min unwritten |
| `RECIPE_MAX_SUBMODULES`, `MAX_CLAIM_SUBMODULES`, `MAX_REPO_TOKEN_BUNDLE_CHARS` | `libs/runtime/protocol/recipe.ts`, `protocol/messages.ts`, `contracts/repo-token-bundle.ts` | 16, 16, 5,500 chars | the git submodules one recipe lists and one claim fetches; the sealed token that carries their download tokens must stay under a message's 8 KiB, so a recipe whose submodule tokens do not fit fails the mint naming the size |
| `RUN_TIMEOUT_MS` | `apps/runtime/src/worker/run/run-orchestrator.ts:123` | 45 min | booting/testing budget of a Run |
| `RUN_REPORT_RESERVE_MS`, `RUN_CLASSIFY_GRACE_MS` | `apps/runtime/src/worker/run/run-deadline.ts` | 3 min, 90 s | a Run's tests stop this long before `RUN_TIMEOUT_MS`, the round in flight included, so it publishes what it decided before the sweeper cancels it; of that, the intent classifier may use 90 s (then a finding stays `uncertain`) |
| `DEFAULT_OUTPUT_TOKENS`, `SECOND_ASK_OUTPUT_TOKENS`, `TURN_TIMEOUT_MS` | `libs/runtime/api/domain/budget.ts`, `apps/runtime/src/worker/agent/worker-plan-client.ts`, `http-model-turn.ts` | 16,000, 32,000, 290 s | output tokens of one model turn, its thinking included; a planner turn cut there, or one that calls no tool, is asked once more with the second number (`run.plan.asked_again`); the time of one turn |
| `DRAIN_MAX_MINUTES` | `apps/runtime/src/worker/drain/executor-lifecycle.ts` | 150 min | how long a draining worker (a newer task of another release in its slot is up, `RUNTIME_EXECUTOR_ID=@auto` only) waits for its own PENDING workflows; checked before any other drain step; past it the task fences itself, clears protection, marks its row drained and exits, and its peers recover what it still ran (a live executor of its release) or end it as the deploy's |
| `DRAIN_CALL_TIMEOUT_MS` | `apps/runtime/src/worker/drain/executor-lifecycle.ts` | 60 s | one drain call (registry query, DBOS or broker call) unanswered by then fails the drain step, which runs again on the next 15 s tick; the heartbeat has its own timer and never waits on it |
| `EXECUTOR_SELF_FENCE_MS` | `apps/runtime/src/shared/persistence/executor-registry.ts` | 2 min | an `@auto` worker whose last accepted heartbeat was sent this long ago (monotonic clock) exits before its next step; peers read an executor dead at `EXECUTOR_LIVE_TTL_MS` (3 min) |
| `PROTECTION_MINUTES`, `PROTECTION_RENEW_MS` | `apps/runtime/src/worker/drain/ecs-protection.ts` | 20 min, 5 min | ECS scale-in protection one call holds, and how often a live, undrained `auto` task renews it; a hung task loses it within 20 min |
| `SUITE_STAGE_MARGIN_MS` | `apps/runtime/src/worker/run/run-orchestrator.ts:125` | 5 min | time a Run keeps for exercised read, verdict and publish after the suite stage |
| `BASE_FIRST_MAX_MS / BASE_FIRST_POLL_MS` | `apps/runtime/src/worker/run/run-orchestrator.ts:346` | 20 s / 1 s | how long the PR side waits for the base side to start first |
| `WARMUP_MAX_TRIES / WARMUP_INTERVAL_MS` | `apps/runtime/src/worker/run/replay.ts:72` | 3 / 1 s | unrecorded HTTP warm-up sends before round 1 until the app answers < 500 |
| `REPLAY_PROBES_AHEAD` | `apps/runtime/src/worker/run/replay.ts:554` | 1 | how many planned probes past the first undecided one may play rounds on a side it no longer needs; 0 replays them one after the other. Changing it changes the order of the replay's DBOS steps (new `RUNTIME_RELEASE_VERSION`) |
| `HARD_EXPIRY_MINUTES` | `libs/runtime/environment/environment-runtime.ts:464` | runtime 60, setup 75, mcp 240, custom_agent 45, sandbox 45, preview 120, suite 105 min | the cell destroys a claim machines at this ceiling; the only place a ceiling is written: the Go cell's `ClaimHardCeilingMinutes` is generated from it and the hub reads it (`ceilingMinutesOf`), see "Claim ceilings" below |
| `READY_TIMEOUT_MINUTES` | `libs/runtime/environment/environment-runtime.ts:472` | runtime 15, setup 74, mcp 15, custom_agent 15, sandbox 2, preview 30, suite 45 min | hub wait from claim.acquire to claim.ready (the boot/build timeout) |
| `PREVIEW_RECORD_DAYS / PREVIEW_IDLE_MINUTES / PREVIEW_CEILING_MINUTES` | `libs/runtime/contracts/preview.ts:33` | 1 day / 15 min / 120 min | a preview record ends (`expired`, audit reason `max_age`) 1 day after it was created, and sooner on a newer Run of the PR or the PR merged or closed; idle and ceiling are the defaults of the org's preview settings |
| `PR_BUILD_READY_TIMEOUT_MINUTES` | `libs/runtime/environment/environment-runtime.ts:491` | 30 min | PR side boot (build of the PR commit) wait |
| `RUN_BOOT_MEASURED_MARGIN` | `libs/runtime/environment/environment-runtime.ts:497` | 1.5 | a Run's ready wait grows to the environment setup's measured boot (`setupBootMs`: the boot step less its `capacityWaitMs`, the time it waited for a machine) times this, capped at `READY_TIMEOUT_MINUTES.setup` (74) and at the Run's own ceiling: why a Run's boot timeout reads 36 min and not 15 or 30 |
| `DEFAULT_HEALTH_TIMEOUT_SECONDS / HEALTH_RETRY_INTERVAL_SECONDS` | `apps/runtime/src/worker/env/ready-check.ts:12` | 120 s / 5 s | ready check when the recipe sets none |
| `STABLE_ERROR_TRIES` | `apps/runtime/src/worker/env/ready-check.ts:22` | 6 | identical errors in a row before a health check gives up early |
| `DEFAULT_RESET_TIMEOUT_MS` | `apps/runtime/src/worker/env/ready-check.ts:36` | 120 s | round reset timeout |
| `MAX_HEALTH_TIMEOUT_SECONDS` | `libs/runtime/protocol/recipe.ts:38` | 900 s | upper bound a recipe may set for its health timeout |
| `SETUP_CAPACITY_WAIT_MS` | `apps/runtime/src/worker/setup/boot-once.ts:38` | 30 min | a setup waiting for room on a host; past it the setup ends blocked `no_capacity` with "no machine was free for N min" (`capacityTimedOut`), shown as "No machine free", never a boot failure. The wait is kept on the boot step as `capacityWaitMs`, apart from the boot's own time |
| `READY_CHECK_CEILING_MARGIN_SECONDS` | `apps/runtime/src/worker/setup/boot-once.ts:28` | 120 s | margin kept below the setup ceiling for the ready check |
| `CELL_LOST_WAIT_MS` | `apps/runtime/src/worker/env/capacity-wait.ts:23` | 4 min | how long a Run waits for a lost cell before giving up on it |
| `RECIPE_AUTHOR_CLIENT_TIMEOUT_MS` | `apps/runtime/src/worker/agent/http-recipe-author.ts:17` | 11 min | one call to Kody recipe author |
| `ADMISSION_WAIT_MS / ADMISSION_APPROVAL_MS` | `apps/runtime/src/shared/admission/admission-contract.ts:148` | 30 min / 7 days | durable admission deadline; fork approval wait |
| `FORWARD_WAIT_MS` | `apps/runtime/src/worker/suite/suite-engine.ts` | 90 s (poll 5 s) | a suite shard's command waits for every localhost-forwarded service to answer; then the shard's specs are `infra` `forward_down` |
| `minPids` / `mbPerPid` | `apps/runtime-cell/internal/drivers/dockergvisor/size.go` | 2048 / 4 MB | the most tasks (processes and threads) a claim, each of its services and its builds may hold: its memory over 4 MB, never under 2048 (8 GiB: 2048, 28 GiB: 7168). It replaces a compose file's own `pids_limit`; at the cap a fork or `docker exec` fails with `Resource temporarily unavailable` |
| `MAX_LOST_POLLS` / `REFUSED_POLLS_MS` | `apps/runtime/src/worker/suite/detached-exec.ts` | 3 polls / 5 min | a suite command is `infra` after three lost polls in a row (`transport_lost`), or after five minutes of docker refusing to start the poll in the container (`exec_refused`, e.g. a container at its task cap); the cause carries what docker said |
| `HOST_WAIT_MS` | `apps/runtime/src/worker/suite/suite-engine.ts:174` | 10 min | suite run waits for a host |
| `SHARD_CELL_RETRY_MS` | `apps/runtime/src/worker/suite/suite-engine.ts:200` | 10 s | pause before a shard asks again for a cell the hub does not hold |
| `SUITE_STAGE_BUDGET_MS` / `SUITE_STAGE_HARD_MS` | `apps/runtime/src/worker/run/run-orchestrator.ts` | 82 min / 90 min | a Run's suite stage: build budget (45) + shard cap (25) + re-run (12), from the Run's start, less 5 min margin; the hard bound is also the hub's clamp on the PR image wait (replaces `PR_IMAGE_WAIT_MS`) |
| `IMPORT_GRAPH_LIMITS.reads` / `IMPORT_GRAPH_LIMITS.millis` | `libs/runtime/planner/import-graph/reach.ts` | 2,000 reads / 100 s a round (were 1,000 / 60 s) | files the entry finder reads per plan round and the time it may spend; a round that stops at either logs `capHit` or `stopped: time`, and the planner is then sent back to explore before a plan with no probe stands. 1,000 reads of a large monorepo took 40-60 s; the round itself stops at 4 min (`TEST_PLANNER_TIMEOUT_MS`) |
| `RUN_PLAN_LIMITS.maxExplore` / `maxExecRounds` | `libs/runtime/contracts/run-plan.ts` | 8 commands over the plan (was 5) / 2 (rounds 0, 1, 2) | commands the planner may run on the base machine and the rounds that run them. A fourth round would pass the Run default 200k tokens (80k + 3 x 50k). The product validates the request against them: deploy the product before the runtime-worker |
| `IMPORT_GRAPH_LIMITS.fileBytes` | `libs/runtime/planner/import-graph/reach.ts:44` | 384 KB (was 128 KB; the route extractor's own `routes.ts` read stays 128 KB) | a file the entry finder reads whole; a longer file is cut and read as `unknown`, never "does not call the change". Per route file at most 32 importer paths and 4000 steps |
| `IMPORT_GRAPH_LIMITS.cacheCommits` / `RUN_FILE_TEXTS_LIMITS` | `libs/runtime/planner/import-graph/reach.ts`, `libs/runtime/planner/run-file-texts.ts` | 4 commits / 8 Runs, 4 MiB a Run, 45 min | the planner's process-wide commit graphs, keyed `<org>/<repo>@<base>` (later rounds and Runs of the org on that base start warm); the file texts a Run read, never read again and never counted against a round's reads or calls |
| `PLAN_OVERLOAD_RETRY_MS / PLAN_OVERLOAD_MAX_PAUSE_MS / PLAN_OVERLOAD_MAX_TOTAL_MS` | `apps/runtime/src/worker/agent/http-run-plan.ts` | 10 s, 30 s / 45 s / 90 s | planner round the provider refused with 429 (not the budget), 503 or 529: pauses before tries 2 and 3, a `Retry-After` cap, and the total pause |
| `GIVEN_LIMITS`, `GIVEN_MAX_TRIES / GIVEN_INTERVAL_MS` | `libs/runtime/contracts/probe-given.ts`, `apps/runtime/src/worker/run/given.ts` | 5 requests, 6 captures, 4096 characters per value (a session token fits) / 3 tries, 1 s | a probe's given requests: size, and how often one is sent again while the app starts (a write only on 503) |
| `PROBE_HOLD_LIMITS` | `libs/runtime/protocol/messages.ts` | 6 values, 32 path segments, 200 characters a key, 4096 bytes a value | a value of a given's answer that the redaction masks (a session token) stays in the cell, which fills it into later probes of the same claim and service; the worker gets only its name |
| `TEST_PLANNER_LIMITS.liveTokensKept` / `liveSearches` | `libs/runtime/planner/test-planner.agent.ts` | 160,000 / 30 | a live plan: tokens of the Run (`RUNTIME_MAX_TOKENS_PER_RUN` on the worker, `API_RUNTIME_LLM_MAX_TOKENS_PER_RUN` on the API: set both) its one conversation leaves free, or a fifth when larger, and its `search_code` calls |
| `PLAN_REPORT_MAX_BYTES` | `apps/runtime/src/worker/run/plan-report.ts:15` | 8000 | size of `report->'plan'` |
| `RERUN_TIMEOUT_MS / MAIN_HOST_ATTEMPTS` | `apps/runtime/src/worker/suite/suite-engine.ts:208` | 12 min / 2 | re-run phase cap; attempts to get each main host |
| `SUITE_MAIN_RERUN_HOSTS` | `libs/runtime/protocol/recipe.ts` | 6 | main's re-run spreads its failed specs over up to this many template hosts side by side (shards 63..68); the product mints one download token for each |
| `DEFAULT_SHARD_TIMEOUT_MS` | `apps/runtime/src/worker/suite/suite-config.ts:8` | 25 min | one suite shard |
| `RUNNER_CAPABILITIES` | `libs/runtime/suite/runners.ts` | cypress: `,` in order, results at spec end, short batches; playwright and custom: ` `, none of those | what the engine assumes of a runner (how `{specs}` is joined, whether a pull stopped at its spec cap names the spec that held it, whether a CI pull is bounded near the shard cap, whether short batches apply); a new runner is a row here |
| `TUNING_*` | `libs/runtime/suite/tuning.ts` | 5 specs measured; spec cap 3x the longest (>= 60 s), rounded up to the minute; host start > 50% of a shard's target; runner start > 25% of a batch | when Settings, Flows shows a measured suggestion (`suiteTuningHints`, from `runtime_suite_spec_stats` rows of the last 30 days, `SPEC_STATS_WINDOW_DAYS`) |
| `PR_SELECTION_LIMITS`, `DEFAULT_PR_SELECTION_HEADER_LINES` | `libs/runtime/suite/pr-selection.ts`, `libs/runtime/protocol/recipe.ts` | 2000 specs, 512 KiB a spec, 256 KiB map, 500 areas, 5000 globs, 4 `**` a glob / 12 lines | `suite.pr_selection` (e2e-suites.md 6.3): past any of them the product sends no selection and the worker selects as without one |
| `SUITE_CHECK_TIMEOUT_MS` | `apps/runtime/src/worker/setup/suite-check.ts:14` | 6 min | suite check during setup |
| `ACQUIRE_TIMEOUT_MS / SNAPSHOT_TIMEOUT_MS` | `apps/runtime/src/worker/sandbox/sandbox.service.ts:50` | 4 min / 10 min | code sandbox acquire; snapshot |
| `MAX_STAGE_LAYERS` | `libs/runtime/api/application/recipe-author/authored-files-policy.ts:275` | 30 | RUN/COPY/ADD steps per stage of an authored Dockerfile (host overlay mount option limit) |
| `RESERVATION_TTL_SECONDS / POOL_DEMAND_TTL_SECONDS / RESERVE_ATTEMPTS` | `apps/runtime/src/shared/persistence/cell-directory.ts:177` | 120 s / 120 s / 3 | slot reservation life; pool demand row life; reserve retries |
| `CELL_SILENCE_MS` | `apps/runtime/src/hub/cell-hub.ts:52` | 45 s | a silent cell is dropped by the hub |
| `CELL_CERT_HOURS` | `apps/runtime/src/hub/enrollment/cell-identity.service.ts:17` | 24 h | validity of a cell certificate (cell renews at one third left) |
| `REGISTRATION_ATTEMPTS_PER_WINDOW / REGISTRATION_WINDOW_MS` | `apps/runtime/src/hub/http/registration-rate-limit.ts:6` | 10 / 60 s | cell registration rate limit per address |
| `MAX_STEP_WAIT_MS` | `apps/runtime/src/hub/claims/step-dispatcher.ts:31` | 6 h | longest a claim step waits |
| `PR_IMAGE_MAX_ATTEMPTS_PER_DAY` | `apps/runtime/src/hub/claims/image-store.service.ts` | 3 | push grants per PR commit per day while a `failed` PR image row is restarted by a new builder |
| `PR_IMAGE_MAX_ATTEMPTS_ABSOLUTE` | same | 8 | the same ceiling when the last builder ended without a result (`builder_ended`: the platform's failure, not the PR's) |
| `keptWaitBound` | `apps/runtime-cell/internal/drivers/dockergvisor/bake_keep.go` | 20 min | a claim that pins a bake waits at most this long for that bake's kept images, which the cell loads in the background after it connects; past it the image is built instead (`ErrBakeDataUnavailable`) |
| `adoptWait` | `apps/runtime-cell/internal/drivers/dockergvisor/generation.go:21` | 3 min | one shared wait for the kept images still missing after the tarballs load |
| `prPushAttempts` | `apps/runtime-cell/internal/drivers/dockergvisor/prstore.go` | 3 | tries to push one PR image, each with a fresh registry grant |
| `PR_IMAGE_HARD_TTL_MS / PR_IMAGE_STALE_GRACE_MS` | `apps/runtime/src/hub/claims/image-store.service.ts:16` | 48 h / 90 s | PR image life in the store; grace before a stale one is treated as missing |
| `CI_PR_IMAGE_NO_BUILDER_MS` | `apps/runtime/src/worker/suite/suite-engine.ts` | 3 min | a CI suite's shard that awaits the builder's PR image is refused `no_pr_image` (and builds the PR itself) once no builder started the image for this long; a build in progress is still waited for (`prImageNoBuilderMs` on the acquire) |
| `SETUP_REPO_TOKEN_LIFE_MS` | `libs/runtime/run/setup-repo-tokens.ts:82` | 60 min | repo token of a setup |
| `DEFAULT_MAX_ROUNDS_PER_SIDE` | `libs/runtime/gate/stability.ts:29` | 4 | probe rounds per side for the stability check |
| `BUILD_INPUTS_MAX_FILES / BUILD_INPUT_MAX_BYTES` | `libs/runtime/run/build-inputs.ts:21` | 300 / 8 MiB | build input files sent to the cell |
| `MAX_DIFF_BYTES` | `libs/runtime/run/run-messages.ts:93` | 16 MiB | diff a Run accepts |
| `PUSH_SETUP_STALE_MS` | `libs/runtime/api/domain/push-setup.ts:14` | 2 h | a setup untouched this long no longer holds a push back |
| `BREAKER_COOLDOWN_MS` | `apps/runtime/src/fleet/reconcile.ts:14` | 5 min | fleet circuit breaker cooldown |
| `BUILD_BOOT_GRACE_MS / BUILD_CEILING_MS` | `apps/runtime/src/fleet/template/template-watchdog.ts:9` | 15 min / 150 min | template build boot grace; template build ceiling |
| `ENVIRONMENT_KEY_MARGIN_MS` | `apps/runtime/src/fleet/template/template-trigger.ts` | 5 min | margin past `HARD_EXPIRY_MINUTES.setup` (read from `libs/runtime/environment`, 75 min today) after which the trigger's in-process environment key of a build that never settles is released (`template.key_expired`) |
| `REBUILD_WINDOW_MS / REBUILD_FAILURE_BACKOFF_MS` | `apps/runtime/src/fleet/template/template-rebuild.ts:18` | 24 h / 30 min | template rebuild window; backoff after a failure |
| `TEMPLATE_STOP_AFTER_FAILURES / PLATFORM_BAKE_RETRY_HOURS` | `apps/runtime/src/fleet/template/template-store.ts` | 3 / 6 h | a fingerprint whose build failed 3 times in a row on one cell base is not built again by itself (`retries_stopped:<n>:<failure>`, log `template.retries_stopped` with `alarm: true`) until a new cell base, a new fingerprint or an admin's retry; a failed image bake (`image_bake_failed:<reason>`, or `bake_failed:error`/`timeout`/`cleanup_pending` on older rows: Kodus's side, not the setup's) stops the same way but is tried again by itself 6 h after its last failure |
| `TEARDOWN_BOUND_MS / TEARDOWN_FIRST_WAIT_MS / TEARDOWN_MAX_WAIT_MS` | `apps/runtime/src/fleet/per-run-host.ts:79` | 24 h / 60 s / 15 min | per-run host teardown retries |
| `RUNTIME_LIMITS` | `libs/runtime/health/stuck.ts:18` | mirror of the bounds above | copy used by the stuck detector; keep equal (stuck-bounds.spec.ts) |
| `DefaultMaxClaimSteps / MaxClaimStepsLimit` | `apps/runtime-cell/internal/agent/agent.go:111` | 4 / 64 | default and cap of -max-claim-steps |
| `bakeTimeout` | `apps/runtime-cell/internal/agent/image_policy.go:18` | 90 min | cell: one bake |
| `guestReadyTimeout` | `apps/runtime-cell/internal/agent/sandbox.go:115` | 30 s | cell: sandbox guest agent ready |
| `recipeStepTimeout` | `apps/runtime-cell/internal/drivers/dockergvisor/recipe_steps.go:47` | 10 min | cell: one recipe step |
| `layerBuildTimeout` | `apps/runtime-cell/internal/agent/layer_build.go:34` | 10 min | cell: one tool-layer build |
| `upTimeout` | `apps/runtime-cell/internal/drivers/microvm/env.go:324` | 600 s | cell: microVM environment up |
| `DefaultPullTimeout / remotePushTimeout` | `apps/runtime-cell/internal/drivers/dockergvisor/remotecache/remotecache.go:700` | 10 min / 30 min | cell: remote cache or bake-share pull; build-cache push (cache_remote.go:48) |
| `storeReachTimeout / storeReachMemory` | `apps/runtime-cell/internal/drivers/dockergvisor/store_reach.go` | 3 s / 5 min | cell: before a build uses the image store's cache (the builder's registry import/export, the cell's own pull), a TCP connect to the store; a store that does not answer is skipped for 5 min per store host, logged once (`build.cache.store_unreachable`), and the setup's boot step says the cache was not saved because the store could not be reached |
| `registryStartTimeout` | `apps/runtime-cell/internal/drivers/dockergvisor/registry/registry.go:694` | 20 s | cell: per-build registry container start |
| `DefaultDiskWatchEvery` | `apps/runtime-cell/internal/agent/disk_watch.go:115` | 15 s | cell: disk watchdog period |
| `pool DefaultMax / DefaultTTL` | `apps/runtime-cell/internal/agent/pool/pool.go:28` | 4 / 4 h | cell: warm pool size and TTL defaults |

## Suite quarantine policy (migrations 83 and 84)

These are per-environment database settings, not process environment variables. `runtime_suite_quarantine_policy` defaults to `auto_entry=true`, `entry_flaky_count=1`, and `recovery_target=3`. The product's `GET/PUT /runtime/environments/:id/suite/quarantine-policy` exposes them; `PUT` is audited and versioned. A test's `automatic | always | never` override lives in `runtime_suite_test_quarantine` and is managed through the suite tests policy route. Entry counts distinct commits with the same failure signature on unaffected specs with complete diff reach. Confirmed regressions always block, even for a known title and signature.

## Learned login limits

| Knob | Value | Where |
|---|---|---|
| Explore rounds per role per Run (learner) | 4 | `LOGIN_LEARNER_LIMITS.exploreRounds`, `apps/runtime/src/worker/agent/login-learner.ts` |
| Save attempts per role per Run | 2 | `LOGIN_LEARNER_LIMITS.saveAttempts` |
| Sign-in steps / timeout | 12 / 45 s | `LOGIN_SESSION_LIMITS`, `libs/runtime/contracts/login-session.ts` |
| `runtime_login_scripts` retention | 365 days since last update | `runtime-schema.ts` retention list |
