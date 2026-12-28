# Build cache off the cell

> Status (checked against code 2026-11-28): implemented. Eviction ledger, hub table, environment view and the OCI remote cache (`-gvisor-build-cache-remote`) are built; flag-gated, not deployed, export time and cache size not measured.

What it fixes: the dev cell's disk floor evicted every
environment's build state on 2026-11-13, their pull requests built cold, calcom's past the 30 min boot wait, and the
environments still read "active".

## 1. What the cell keeps today

- **The state** (`buildstate`, `-gvisor-build-state`): BuildKit's whole root per environment, `EnvKey(cell, org, env)`,
  layers and `RUN --mount=type=cache` directories. The default branch's setup writes it (seed); every other build reads
  a copy-on-write view. It is the fast path: demo-twenty's PR boot on it took 0 ms of view time.
  On an agent37 host the work directory is an XFS (reflink) file system in a sparse file on the data disk, mounted at
  every boot, so views are reflink clones and the snapshot keeps the state. (The previous provider, boat, removed
  2026-12-04, restored the work directory lazily on a FUSE disk with no reflink; `-gvisor-build-state-views-dir`, which
  puts each build's view on a local disk, exists for a host like that and no current provider needs it. A reflink clone
  always wins over it (`views_dir.go`): an overlay view made BuildKit fall back to its native snapshotter, which misses
  every layer the seed wrote under `runc-overlayfs`, and the customer's PR build ran cold past the 30-minute boot limit.
  `build.state.store view=clone` at start says the host takes the fast path.) Without the state
  (`build.cache.input mode=exported`) each PR build imported the 4.5 GB exported cache inside gVisor: 140 to 420 s per
  service on a 4-service monorepo, with its build steps taking 3 to 19 s.
- **The exported cache** (`buildcache`, `cache/env/<key>/<service>`): a `type=local` BuildKit cache. Until P2 of the
  2026-11-14 review it was written only by a setup that could not hold the state; a setup that seeded the state
  exported none, to save minutes. Now every seeding setup exports it next to the state (`build.go`,
  `buildCacheInput`), so an evicted state leaves its environment's builds warm on layers
  (`build.cache.input mode=exported`, a new seed `state_seed_exported`), not cold. Cache mounts are never exported.
- **The disk floor** (`-gvisor-build-state-min-free-gb`, 20): below it, the states nobody holds that are cheapest to
  keep go first (`buildstate/cost.go`: the seconds the last build that made the state from none took, halved for each
  day unused; larger first on a tie), then, still below it, the exported caches no build reads, those whose state is
  still on the cell first (`build.state.evicted rebuildSeconds`, `build.cache.evicted`). Before P2 it was least
  recently used only, and nothing else held the layers, so the next PR build of that environment ran cold
  (`build.cache.input mode=cold`).

## 2. Research

BuildKit's own exporters ([README](https://github.com/moby/buildkit/blob/master/README.md),
[Docker cache backends](https://docs.docker.com/build/cache/backends/)):

| Exporter | Status | What matters here |
|---|---|---|
| `type=registry` | stable | `ref`, `mode=min|max`, `compression=zstd`, `image-manifest=true` (default since v0.21), `ignore-error`. Needs the builder to reach the registry |
| `type=local` | stable | an OCI image layout (`index.json`, `blobs/sha256`), `tag`; import takes `src`, `tag`, `digest` ([local](https://docs.docker.com/build/cache/backends/local/)) |
| `type=s3` | experimental | `bucket`, `region`, `prefix`, `name`, `endpoint_url`, `use_path_style`, `upload_parallelism`, `touch_refresh`. Credentials on the BuildKit daemon; no presigned mode |
| `type=gha` | beta | 10 GB per repository, evicted after 7 days unused, rate limits ([GitHub](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching), [Docker](https://docs.docker.com/build/cache/backends/gha/)) |
| `type=azblob` | experimental | Azure only |

- `mode=max` exports every intermediate layer, `mode=min` only the final image's; inline cache is min only.
- **Cache mounts are never exported** by any exporter: [moby/buildkit#1512](https://github.com/moby/buildkit/issues/1512)
  is open, and a maintainer declines to combine them with remote backends. Docker points to
  [buildkit-cache-dance](https://github.com/reproducible-containers/buildkit-cache-dance) (Apache-2.0)
  ([GitHub Actions cache](https://docs.docker.com/build/ci/github-actions/cache/)). So the state stays the only place a
  `--mount=type=cache` survives; the remote cache brings back layers (a `yarn install` layer whose lockfile did not
  change is a hit), not compiler caches.
- A local cache moved between hosts: Docker's own GitHub Actions example saves the `type=local` directory with
  `actions/cache` (a tar) and restores it on another runner. No primary doc guarantees it; the layout is
  content-addressed, so the cell checks every blob on the way back.

How others keep a build cache:

| Product | How | Isolation |
|---|---|---|
| Depot | the layer cache on a volume per project, moved from EBS to Ceph on NVMe ([cache v2](https://depot.dev/blog/cache-v2-faster-builds)); 50 GB default, 25 to 1000 GB | per project, "never shared across customers or projects" ([docs](https://depot.dev/docs/container-builds/overview)) |
| Blacksmith | a sticky disk per cache key holding the builder's whole state, layers and cache mounts, in Ceph; committed only when the job succeeds; evicted after 7 days idle; $0.50/GB-month ([docs](https://docs.blacksmith.sh/blacksmith-caching/docker-builds)) | per repository, runners get ephemeral tokens |
| Namespace | persistent cache volumes per workspace, generations, `nscloud-cache-allow-commit-from-{branch}` limits who writes ([runner configuration](https://namespace.so/docs/reference/github-actions/runner-configuration), [volumes](https://namespace.so/docs/caching/volumes)) | microVM builders private to a workspace |
| Docker Build Cloud | one EC2 instance and EBS cache volume per builder, shared by the org's team ([docs](https://docs.docker.com/build-cloud/)) | per org, no shared processes or data |
| Earthly | satellites and `--remote-cache` (a registry); Earthly Cloud shut down on 2025-07-16 ([post](https://earthly.dev/blog/shutting-down-earthfiles-cloud/)) | not current |

Security:

- Cache poisoning is a write-side problem. GitHub scopes restores to the branch, its base and the default branch, and
  gives low-trust triggers read-only cache tokens ([changelog](https://github.blog/changelog/2026-06-26-read-only-actions-cache-for-untrusted-triggers/),
  [cache-mode](https://github.blog/changelog/2026-09-10-control-github-actions-cache-access-with-cache-mode));
  attacks: [Monsters in your build cache](https://adnanthekhan.com/2024/05/06/the-monsters-in-your-build-cache-github-actions-cache-poisoning/),
  Nx CREEP ([CVE-2025-36852](https://nx.dev/blog/creep-vulnerability-build-cache-security)): only the trusted branch
  writes the tier others read.
- BuildKit's own advisory [GHSA-f2v9-hprr-32q3](https://github.com/moby/buildkit/security/advisories/GHSA-f2v9-hprr-32q3)
  (unvalidated layer DiffIDs, fixed in v0.33.1); Red Hat's mitigation is not to share a BuildKit cache across tenants
  ([CVE-2026-93318](https://access.redhat.com/security/cve/CVE-2026-93318)).
- A digest proves a blob is the one the manifest names, not that the manifest maps the right cache key to it: trust
  sits with who may write.

Licenses: BuildKit, distribution/registry, zot and buildkit-cache-dance are Apache-2.0. MinIO's server is AGPLv3 and
its repository was archived on 2026-04-25 ([minio/minio](https://github.com/minio/minio)): not used. No new Go module.

Size and cost: no primary benchmark of `mode=max` against `min` was found. One report shows a `type=local,mode=max`
export of 127 s ([build-push-action#1054](https://github.com/docker/build-push-action/issues/1054)). S3 transfer in
region is free and a GET costs $0.0004 per 1,000 ([pricing](https://aws.amazon.com/s3/pricing/)); at about
$0.023/GB-month (list price, not confirmed on the page), 20 GB per environment is about $0.50 a month.

## 3. Decision

1. **Now:** an evicted state is never silent. The cell keeps a ledger of whose state it evicted, the hub stores it, the
   environment needs a setup again, and a Run that built cold because of it says so.
2. **Target:** the build cache survives the disk floor by living off the cell, in an OCI registry, written only by the
   default branch's setup and moved by the cell, never by the builder. The state stays the fast path.

Not chosen: the builder exporting `type=registry` or `type=s3` itself. The builder runs the code under test with no
process sandbox inside BuildKit (`registry.go`, "Security model"): whatever credential or route it holds, the pull
request holds. Persisting the whole state off the cell (Blacksmith, Depot) carries cache mounts too, but needs a
network block device or a tree of hundreds of thousands of files per environment; left for when the remote cache is
measured.

```mermaid
sequenceDiagram
    participant S as Setup (default branch)
    participant C as Cell
    participant R as Registry off the cell
    participant H as Hub
    participant P as PR build
    S->>C: build (seed state, export mode=max)
    C-->>R: push blobs + manifest o-<org>/e-<env,service>:cache (background)
    C->>C: disk floor evicts the state (ledger: org, env, at)
    C->>H: heartbeat evictedBuildStates
    H->>H: runtime_build_state_evictions (v33)
    P->>C: build, no state
    C->>R: pull, every blob checked against its digest
    C->>P: import the pulled cache (type=local, read only)
    C->>H: claim.ready / boot_timeout
    H->>P: Claim.buildStateEvictedAt (the Run says it built cold)
```

## 4. What is built

**The ledger** (`buildstate/evicted.go`). Each build writes an owner mark (`.kodus-env`: org, environment) in the
state; eviction reads it from what it moved to the trash and records `buildkit/evicted/<EnvKey>` (newest 64, read back
on a restart). A seed of that environment clears it. A state evicted before it had a mark is logged
(`build.state.evicted reported=false`) and not reported. A build that finds its state evicted logs
`build.state.missing`, and `build.cache.input` carries `stateEvictedAt`.

**To the hub** (protocol feature `buildStateEvicted`, cell to hub). `heartbeat.evictedBuildStates` is the cell's whole
ledger each beat, sent only to a hub whose hello ack accepts the feature; from a cell that named it, none sent is none.
The hub writes `runtime.runtime_build_state_evictions` (Runtime schema v33) only when the list changed
(`cell-hub.ts`, `syncEvictedBuildStates`), and puts the eviction time on a claim's outcome
(`Claim.buildStateEvictedAt`, `Blocked.buildStateEvictedAt`; `claim.service.ts`).

**On the screen and in the PR comment.** The environment view carries `buildCache: { state: 'evicted', evictedAt,
cellId, reason: 'disk_floor' }` when the eviction is on the cell of the last setup and after it finished
(`environment-view.ts`, `buildCacheOf`); the screen shows "Needs setup again" with when and why, next to its "Set up
again" button. A Run's report carries `coldBuild` and its blockers a `cause`: the comment says "The build of this PR
ran with no cache: the build cache of this environment was removed to free disk (...); a new setup restores it. Set it
up again." A `boot_timeout` reads "the boot did not finish within its wait", never "the machine ran out of
resources", and the hub's message names the claim's own wait (a Run's), not the setup's.

**The remote cache** (`remotecache`, `cache_remote.go`, `-gvisor-build-cache-remote`):

- Store: an OCI distribution registry, `http(s)://host[:port]/<prefix>`, plain HTTP only on loopback, optional basic
  auth from `-gvisor-build-cache-remote-auth-file`. Pushed as one OCI image manifest per environment and service,
  `artifactType application/vnd.kodus.buildkit-cache.v1`: its config is the cache's `index.json`, its layers the
  cache's blobs as they are. Tag `cache`, the latest seed's.
- Push: a seeding setup exports `type=local,mode=max,compression=zstd` (on the state or not); when the build succeeds
  the cell promotes the export to the environment's exported cache on this cell and pushes that generation in the
  background (only the blobs the registry lacks), holding it while it goes. Nothing else pushes.
- Pull: a build with neither the state nor an exported cache on this cell, or a seed whose state is new, pulls into
  a generation of the environment's exported cache (one pull per environment and service at a time, 10 min at most),
  then imports it as before (`build.cache.input mode=remote`, or `state_seed_remote`). Every blob is checked against
  its digest and size as it streams; a cache that fails any check is dropped whole and the build runs cold.
- Isolation: repository `<prefix>/o-<h(org)>/e-<h(org, env, service)>`, hashes, the org a path segment of its own so a
  registry's access rule can grant one org's prefix and nothing more. Another org's key is another repository.
  The credential goes to the registry only, never to a host a blob read redirects to.

## 5. Dev and production

| | Dev (what the code was tested against) | Production needs |
|---|---|---|
| Store | the dev cell's own registry, `-gvisor-build-cache-remote http://localhost:5000/kodus-build-cache` (the one the browser runner image is pushed to). It survives the build state's eviction, not the cell's disk: on the same disk | a registry off the cell: distribution or zot (Apache-2.0) with its S3 storage driver behind TLS, a credential per cell, an access rule per org prefix, and a lifecycle rule (7 to 14 days unused). ECR works as an OCI registry but needs a token refresher, not built |
| Customer cells | n/a | their own registry only; never Kodus's |
| The evidence store | not used: its grants are single presigned uploads per Run step, bounded in bytes, a poor fit for tens of GB per environment | — |

Tests: `go test -race` on `buildstate`, `remotecache` (an in-memory registry: round trip, another org finds nothing, a
tampered blob fails the pull, a manifest the cell did not push is refused, credentials stay off redirects) and the
driver (`cache_remote_test.go`: the evicted state's PR build imports the setup's cache, a seed on an evicted state
starts from it, only the seed pushes). Not measured: the export's added time on a seeding setup, the cache's size and
the pull time on calcom. Those are the first numbers to take with the flag on.

## 6a. A PR side on a template host: why it can build cold, and the recipe that keeps it short

How the PR side gets its cache (`build.go` `buildCacheInput`, ~519-589, logged at `build.go:953` as `build.cache.input mode=`):
the state of `EnvKey(envCell, org, env)` (`buildstate.Acquire`), else the exported cache of the same key, else cold. `envCell`
(`cache.go:25`) is the template cell's id once the host adopted the template's bake catalog (`generation.go:100`, only a fleet
host whose bound key names an org: `config.go` `bakeAdoptOrg`). The claim names none of this: the state is keyed by the
claim's org and environment tags, so `imageId`, `skipBake` and `repos` change which image the main side takes, never which
state the PR build reads.

Causes of `cold` or `exported` on such a host, most likely first, and the line that proves each:

1. **The recipe's layers after `COPY` rebuild whatever the diff.** `mode=state` yet `build.steps.cached` low and `tsc` running:
   the state is used, the layer is not valid. Not a cell fault (see the recipe below).
2. **The state is not under the key the host looks for.** `build.state.missing evicted=false cell=<id> key=<k> others=<n>` with
   `others` above 0: the disk holds a state under another cell id (the catalog was not adopted: `bake.catalog.adopted` absent,
   or `bake.catalog.quarantined reason=foreign_cell`). With `others=0` the template's disk carries no state (work dir not on the
   kept path, or the template's setup did not seed: `seedsCache` is set only for `refSource=default_branch`).
3. **The view cannot be made.** `build.state.overlay_failed`, or at start `build.state.views_beside_state` (no reflink and no
   views dir on a FUSE work dir); then `mode=exported`, 140 to 420 s of import.
4. **The state is held by a seed.** `build.state.busy`: the template or a setup is writing it.
5. **The overlay refused a layer.** `build.state.fallback reason=...`: the build ran again with no state.
6. **The view is an overlay on a host that reflinks.** `build.state.store view=overlay` (or `overlay-volatile`) where the
   work dir is XFS: every step reruns, and the builder's root grows a `runc-native` directory beside the seed's
   `runc-overlayfs`. A cell older than `views_dir.go` let `-gvisor-build-state-views-dir` override the clone.
7. **No cell flag.** No `build.state.store` line at start, or `build.cache.input mode=cold` with no `build.state*` line:
   `-gvisor-build-state` is off in the base's `CELL_ARGS`.

Recipe shape (the recipe's, not the product's): order the Dockerfile so the source `COPY` comes after the dependency layers
(`COPY package.json pnpm-lock.yaml pnpm-workspace.yaml` of every workspace, then install, then `COPY . .`), and keep the
compiler's incremental state in a cache mount, which the build state keeps and no exporter does:
`RUN --mount=type=cache,target=/app/.tsbuildinfo-cache pnpm tsc -b --incremental --tsBuildInfoFile /app/.tsbuildinfo-cache/app.tsbuildinfo`
(`tsconfig` `"incremental": true`, `tsBuildInfoFile` under the mount; a project-references build rebuilds only the projects
a changed file reaches). A 1-line diff then costs the changed project's `tsc`, not the whole tree's 118 to 149 s. Not measured here.

## 6. Open

- The environment template is no longer rebuilt on every main push (host-providers.md 8.2.2), so a Run host's build runs over
  a template that can be many main commits behind. It uses the state and the exported cache the template's disk holds
  (section 1); a state the disk floor evicted is still shown on the environment page. Not measured: that build's time
  against the template's age.

- The export adds time to every seeding setup (mode=max); measure it on calcom before production.
- Cache mounts stay on the cell: a cold state still recompiles what a cache mount held.
- The hub matches an eviction to the cell of the environment's last setup; with several cells, a Run placed on another
  cell builds from that cell's own state and is not flagged.

## 5. Where a boot's time is named

A boot's time is one list of phases (claim.ready `timing.phases`, claim.failed and claim.progress `phases`; the Run page lists
one line each), and every part between the claim asking to boot and the app answering is in it. BuildKit's own steps
(`buildprogress`) keep their names; the cell adds the parts BuildKit cannot see (`build.go`, `up.go`):

| Phase | What it times |
|---|---|
| `build slot` | waiting for one of the cell's build slots (still running when the claim's ceiling cut it) |
| `cache state` | taking the environment's BuildKit state view |
| `cache pull` | pulling the exported cache from off the cell |
| `builder start` | the builder's container and buildkitd, until BuildKit prints its first line |
| `pull shared image` | taking another cell's baked image |
| `start registry`, `pull image` / `docker load`, `stop registry` | the image's way into Docker |
| `cache promote` | a seeding setup moving its export into the environment's cache |
| `release cache`, `clean output` | giving back the cache input and removing the build's output after it |
| `claim sandbox`, `coverage setup`, `render compose`, `pull images` | Up's own steps |
| `compose up`, `first healthy` | as before |

**Builds of one claim run side by side** (`build_lanes.go`). A claim's services used to build one after the other, so a
cold boot of a repo with four built services took the sum of their builds. They now run in lanes: each build holds a
pair of addresses on the claim network (its registry's and its builder's: hosts 8 and 9 for the first, then 6 and 7, 4
and 5, 2 and 3, all below the services, and all named in the claim's policy from the start) and its memory. With no
claim cgroup parent (`-gvisor-claim-limits off`, the fleet's hosts) each builder's `--memory` is an equal part of the
claim's, and the bound is the least of `-gvisor-claim-builds` (at most 4, the addresses there are), the builds that
need the builder, and the claim's memory in blocks of 4 GB (`minSplitBuilderMB`: an 8 GB claim builds two at once at
4096m each, a 4 GB claim one at a time; at 2 GB blocks three builds of an 8 GB claim got 2730m each and a bundler's
was killed, prod 2026-12-16). Under a claim cgroup parent (`-gvisor-claim-limits required`), which holds every builder
of the claim to the claim's memory together, each builder gets the claim's memory (capped at the parent's) and the
blocks are 2 GB (`minBuilderMB`); the kernel bounds the sum. The cell's build slots (`-gvisor-max-builds`) still bound every claim together. What stays one at a time: a setup that
seeds (the default branch's build writes the environment's one BuildKit state and registry seed), and services that
name the same build, which make one image and tag it for the others. A build that fails stops the builds after it in
the project's order at once and leaves the earlier ones running, and the boot reports the first failing service in
that order, whatever finished first. While builds run together their output lines carry `[service]`, and the live
phases of `claim.progress` (which read one build's steps after another's) skip them; the final `timing.buildSteps` and
`build.timing` per service are unchanged.

**Two retries, each once.** A build that fails the way the host can cause runs again before the claim fails
(`build.go`, `buildUnit` and `runBuildPhases`); the log says why in `build.retry reason=...`.
- A RUN step that dies with exit 139 (SIGSEGV under gVisor; BuildKit's error line gives the status,
  `buildprogress.Failure.ExitCode`) runs the build again as it was (`reason=segfault`). So does a RUN step whose own
  output says a process of it segfaulted (`Segmentation fault`, `exit status 139`: `buildprogress.Failure.Segfaulted`)
  though the step exited otherwise, as `update-ca-certificates` inside `apt-get install` did on dev (dpkg failed, the RUN
  exited 100). Any other failure is the code's, and so is a second segfault.
- A builder killed at its memory limit (exit 137), or a build whose failed RUN step printed that a process of its
  command was SIGKILLed (a shell's `Killed`, `signal SIGKILL`, or the step exiting 137, while the builder lived on:
  `stepKilledForMemory`), is out of memory (`driver.BuildOOMError`, which is `driver.ErrOutOfMemory`); the claim's
  blocker is `resources` / `build_out_of_memory` and its message says `passed <memory each build got>`. In a claim that builds in more than one lane
  gets one more try with the claim to itself (`reason=oom_in_lane`): the build leaves its lane, waits until no other
  build of the claim runs (`buildLanes.takeAll`), and runs with the claim's whole memory instead of a lane's share.
  Killed again, or killed in a claim with one lane, it fails as out of memory. The first try shows in the build's
  phases as `failed try in a lane`.

The agent then adds `not measured`: the claim's time from acquire to ready (or to now) minus every phase, when it is a
second or more. BuildKit steps that ran side by side add up to more than the wall time, so it is a lower bound; it
is never negative. A Run whose `not measured` grows has a step nobody times: name it here. The claim.* frames still carry
at most 8 phases (slowest first), taken after the remainder is added, so it shows when it is among the slowest.

## Signals

The cache fails silently by nature (a missed import is a slow build, a failed export is a cold build one PR later), so the
cell says what it did and the hub and worker turn a bad answer into something a person sees. Source of truth:
`libs/runtime/protocol/messages.ts` `BuildCacheSchema` (inside `BuildStepsSchema`); reading rules: `libs/runtime/environment/build-cache-signal.ts`.

**The field.** `claim.ready timing.buildSteps.buildCache` (see "The signal" in section 7), one entry per service:
`input` (`cold`, `state_seed`, `state_overlay`, `none`: what the build began from; `none`: no build ran), `imported`
(`hit`, `not_found`, `error`, `off`) and `exported` (`landed`, `failed`, `off`). A cell that sends none changes nothing below.

| Where | What it shows | Never |
|---|---|---|
| Hub, `claim.ready` log | `buildCacheInput`, `buildCacheImported`, `buildCacheExported`: the distinct values over the services joined with `+`; `cacheGranted` (the claim's grant names `cache` with a pull right) | a service name (repository text) |
| Setup record | `bootTiming.buildSteps.buildCache`; a setup that seeds (default branch, template) whose export is not `landed` ends its `boot` step detail with "the build cache was not saved", plus a `setup.build_cache_not_saved` warning | fail the setup |
| Template build | `template.cache_not_saved` warning and `cacheNotSaved: true` in the build result (read from the template setup's record); the template is still saved and ready | fail or retry the build |
| Run | `buildCache[]` on the projection, per side (and service), apart from `bootTiming` | a service name uncleaned |

**The alarm.** `run.build_cache_not_reaching` (warn, `alarm: true`, with `side`, `claimId` and the three values above) fires
once per side when all hold: that side's claim was granted the cache (`Claim.cacheGranted`), the environment has a ready
template (`runtime_env_templates`, `RunDeps.templates`), and a build ran on the side (`input` is not `none`) whose `imported`
is `not_found` or `off`: the cache the template should have seeded is not reaching the Run. No ready template means no
alarm (nothing was seeded yet); a template read that fails logs `run.build_cache_template_unread` and raises nothing. The
Run is never failed or slowed by any of this.

**What to do when it fires.** `not_found`: the seeding build's export did not land (look for `template.cache_not_saved` or
`setup.build_cache_not_saved` on that environment) or the repository name differs between export and import. `off`: the
build was never asked to import (the grant reached the claim but the cell did not use it; one reason is a store the host cannot reach, below).

**A store the host cannot reach.** Before a build uses the image store (the builder's registry import and export, or the
cell's own pull of main's export), the cell opens a TCP connection to the store's host, bounded at 3 s
(`store_reach.go`, `storeReachTimeout`). A store that does not answer is skipped for 5 minutes per store host
(`storeReachMemory`), logged once in that window (`build.cache.store_unreachable`), and the builds run on the
environment's state, or cold: no build waits minutes on the builder's export retries (dev 2026-12-16: 141 s per build,
then "network is unreachable"). A granted setup whose every build used no store (`cacheStoreSkipped`: `imported` and
`exported` both `off`) says once on its `boot` step that the cache was not saved because Kodus's image store could not be
reached from the machine. Pinned by
`image-store.grant-matrix.spec.ts` (who is granted what), `run-build-cache-signal.spec.ts` (the alarm) and the setup, template
and hub specs named in the commit.

## 7. Path and its tests

The registry build cache (shared-image-store.md step 3) is a chain of links, and four of them broke in a row on
2026-12-02 without a sign: the export sent uncompressed layers and a big upload was cut, so no cache manifest was written
for days while BuildKit printed `writing cache image manifest ... done` (`ignore-error=true` hides the failure); the
tracker took an import's "not found" ERROR for the build's failed step; the hub never granted a Run's base side the cache
repository; a build on a state overlay never imported the cache. Paths are relative to `apps/runtime-cell/`; a test is
`file:Name` in `internal/`. "none" means no test before this section; "added" is a test written with it.

| # | Link | Code | Test |
|---|---|---|---|
| 1 | Grant read from `claim.acquire` | `agent/image_store.go` `grantOf` :37 | `agent/image_store_test.go:TestAClaimsStoreGrantAndPRImagesReachItsBoot` |
| 2 | The cache repository open in the claim's egress policy | `agent/egress_policy.go` :72 | `agent/egress_rules_test.go` (store grant with cache scope, pull right) |
| 3 | The grant names a `cache` repo with pull, live | `dockergvisor/cache_grant.go` `cacheGrantOf` :38 | `cache_grant_test.go:TestAClaimWithoutACacheGrantUsesNoRegistryCache` |
| 4 | Reference: host, repository, tag per service, no attribute injection | `cache_grant.go` `cacheRefOf` :63 | `cache_grant_test.go:TestTheCacheRefIsTheGrantsCacheRepositoryWithATagPerService` |
| 5 | Import decision per cache input (cold, state_seed, state_overlay, local inputs) x setup or not | `build.go` `importsRemoteCache` :1442, call :983 | `cache_grant_test.go:TestImportsRemoteCache`; added `cache_report_test.go:TestRegistryCacheDecisionMatrix` (kind x input x push right), `TestRegistryCacheOnTheStateOfASeedingSetupAndAnOverlayRun` (through a boot on a kept state) |
| 6 | Export decision: seeding setup with the push right only; a PR or Run side never | `cache_grant.go` `attachRemoteCache` :112 | `cache_grant_test.go:TestAPRSideImportsMainsCacheAndNeverExportsIt`, `TestASeedingSetupExportsOnlyWithThePushRight`; added: the matrix above |
| 7 | `--import-cache` spec | `dockercli/dockercli.go` `registryCacheSpec` :963, :1100 | `dockercli/buildkitd_mirror_test.go:TestRunBuildPassesTheRegistryCacheAndTheDockerConfig` (combined); added `dockercli/cache_spec_test.go:TestTheRegistryImportSpecIsExactAndInsecureIsMarkedOnBoth`, `TestNoRegistryCacheNoFlagsAndLocalCacheStaysLocal` |
| 8 | BuildKit import, hit and not found | BuildKit | none; added `dockercli/cache_smoke_test.go:TestSmokeRegistryBuildCache` (opt in), output recorded in `buildprogress/testdata/cache-import-{miss,hit}.txt` |
| 9 | Tracker reads the import step (not found is not the failure; hit; refused is an error) | `buildprogress/buildprogress.go` :224, `CacheImport` :420 | `buildprogress_test.go:TestACacheImportThatFindsNothingIsNotTheFailure`, `TestABuildWhoseCacheImportMissedHasNoFailure`; added `buildprogress/cache_import_test.go` (recorded miss and hit, refused, none) |
| 10 | `--export-cache` spec: mode, compression, force-compression, oci-mediatypes, ignore-error | `dockercli.go` :1106 | string in `buildkitd_mirror_test.go` above; added `cache_spec_test.go:TestTheRegistryExportSpecIsExact` |
| 11 | The export puts zstd layers in the registry (the cut-upload defect) | BuildKit | none; added in the smoke test: the cache manifest must carry `+zstd` layers (dropping `force-compression=true` fails it) |
| 12 | The cache manifest is in the registry after the export | `dockergvisor/cache_report.go` `verifyCacheExport` :91, `dockercli/cache_manifest.go` | none (BuildKit's "done" proved nothing); added `cache_report_test.go:TestTheSeedingBuildVerifiesItsExportInTheRegistry`, `TestAFailedSeedingBuildSaysItsExportFailed`, `dockercli/cache_manifest_test.go`, and the smoke test against a real registry |
| 13 | The next build hits | BuildKit | none; added in the smoke test: the second build, on a builder with no state, reports both layers `CACHED` and the import `read`. The hit rate in the log: `cache_grant_test.go:TestBuildTimingSaysTheRemoteCacheImportExportAndHitRate` |
| 14 | What reaches the hub | `cache_report.go` :43-:79, `build.go` `addBuildSteps` :354, `agent/manifest.go` `readyBuildSteps` :112 | none; added `cache_report_test.go:TestImportedWord`, `TestTheBuildReportSaysWhatTheImportFound`, `TestAddBuildStepsKeepsTheLatestCacheReportOfAService`, `agent/build_cache_test.go`, fixtures `libs/runtime/protocol/fixtures/claim-ready-build-cache*.json` (Go and TS) |
| 15 | The hub grants a Run's base side the cache repository | hub (`libs/runtime/fleet/image-store.ts`) | not the cell's: `libs/runtime/fleet/image-store.spec.ts` |

Of the 15 links, 5 had no test at all (8, 11, 12, 13, 14) and 5 were covered in part (5, 6: no full matrix; 7, 10: the spec only inside one combined string; 9: the miss but not the hit); each has one now. 1 to 4 were covered, and 15 is the hub's.

**The signal.** `claim.ready` `timing.buildSteps.buildCache` is one entry per service built, `{ service, input, imported,
exported }` (zod `BuildCacheSchema` in `libs/runtime/protocol/messages.ts`; Go `protocol.ReadyTimingBuildStepsBuildCacheItem`),
sent only to a hub that accepts `readyBuildSteps`:

- `input`: `cold` (no BuildKit state, the registry cache is the only one), `state_seed`, `state_overlay`, or `none` (a local cache the registry plays no part in).
- `imported`: `hit` when the import was attached and a step came from a cache (`CACHED`); `not_found` when the import step said
  the cache is not there, or was read and no step used it; `error` when it failed another way (a refused token) or the builder printed nothing of it; `off` when none was attached. A `hit` on a state overlay can be the state's layers, not the registry's, unless the import step failed (then it says so).
- `exported`: `landed` when a HEAD of the exact reference the build exported to, with the grant's token, found a manifest; `failed` when an export was attached and none was found (or the build failed first); `off` when none was attached. The check never fails a build; it logs `build.cache.export.missing` (reason `no_manifest` or `unreadable`) and `build.cache.report` (warn when the import errored or the export failed). The token is never logged.

With feature `buildManifests` the entry also carries `manifests` (the first 16 hex characters of the digest of the dependency manifests the build read) and `manifestFiles` (how many files that took), copied into the Run report's `buildCache` and the hub's `claim.ready` log (`buildManifests`): a template build and a PR build of one environment with equal digests should share their install step's cache, so a miss with equal digests is the cache's, not the commit's.

A manifest that existed before the build and an export that failed would still read `landed`; the check proves presence, not freshness.

**The opt-in test** (never run by `go test`; needs Docker):
`KGR_CACHE_E2E=1 go test -tags dockersmoke -run TestSmokeRegistryBuildCache -v ./internal/dockercli/`
(`KGR_BUILDKIT_IMAGE`, default `moby/buildkit:rootless`; `KGR_REGISTRY_IMAGE`, default `registry:2`). It uses the cell's own
`RunBuild`, so the specs are the cell's, on runc.
