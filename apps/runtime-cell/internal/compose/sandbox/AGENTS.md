# apps/runtime-cell/internal/compose/sandbox

The compose allowlist of a cell whose services run on a shared host (S-10): the PR's compose file is checked and rewritten before any container starts, then what compose will really run is checked again. A pure rule package of the cell process; `drivers/dockergvisor` and `drivers/microvm` apply it on every boot, the agent and `buildfingerprint` read its build sections.

## Owns
- `sandbox.go` `Apply`: every key on an allowlist (a new compose feature is closed by default), every host path inside the checkout through real directories (`ResolveInside`, `ResolveWithin` for a workspace's `Root`), no interpolation outside the shell fields, none of the cell's `HostEnv` names; then it forces runsc, no new privileges, pids/memory/CPU limits, the trusted cgroup parent, the claim's network, read-only binds, no published ports, the log bound and disk cap, the resolver, the decoy, a Run's coverage mounts (`Coverage`: the claim's directory writable at `CoverageTarget` and the preload read-only, on the instrumented services only; the one writable bind) and the trust files (`Options`). Refusals are listed all at once (`RefusedError`, `Violation`).
- `canonical.go` `VerifyCanonical`: the same invariants on `docker compose config --format json`, so a YAML trick the first reader did not model cannot pass.
- Capabilities: every service drops ALL and gets back `ServiceCaps` only.
- Builds: `build.go` `Builds` (a build section inside the checkout only; no remote context, ssh, cache export or network mode), `build_secrets.go` `DockerfileSecretIDs` and the org secrets a build asks for. A build section gives way to the image the cell built (`Options.Built`); any other is refused.
- Images: `image.go`. A service the cell did not build names a registry image only: never an image ID or bare hex (Docker resolves an ID prefix of any local image), never the cell's `kodus-*` namespaces on any registry (another org's bakes and builds share the host's Docker), never a registry that is localhost, an address or a single label (where a dotted name answers is checked at the pull, `dockercli.PullServiceImage`). A name made only of hex letters (`cafe`, `dead`) reads as an ID prefix and is refused too. Every service gets `pull_policy: never`; An image-only service whose `image:` is the `image:` of a service this project builds (`sharedBuilt`) is that build's image: Apply gives it the cell's tag, `VerifyCanonical` reads it as built, and `PullImages` leaves it out (compose starts it after the build; its own `pull_policy` never changes the outcome, since every service is forced to `never`). `PullImages` lists what the driver pulls itself (anonymously, within its image bound) before compose runs. An image the host already holds is used only as a registry served it (`dockercli.PullServiceImage`): by digest, or a tag with a registry digest of its repository; one of the cell's own repositories is pulled anonymously even when present.
- Names and addresses: `names.go` `ServiceAddresses` (fixed by name in the claim's subnet), `ServiceMAC`, `ResolvTarget`, `DecoyTarget`, `CoverageTarget`, `CoveragePreloadTarget`; `health.go` the fast start probe (`Options.HealthStartInterval`). A service's `hostname` and network `aliases` go in `extra_hosts` at its own address (`aliases.go` `claimHosts`), kept on the claim network's `aliases` so `VerifyCanonical` reads the same names back; a name under `.internal` (the cell's app and mirror) is refused, and localhost, an address, a service's name or a name two services take is left out.

## Does not own
- Reading and adapting a project for side-by-side runs: `internal/compose`.
- The trust files and their variables: `internal/machinetrust`. Building the images: the drivers.

## Rules and limits
- Every compose file from a checkout passes `Apply` and `VerifyCanonical` before it starts ([`apps/runtime-cell/AGENTS.md`](../../../AGENTS.md) "Untrusted input").
- `PATH`, `HOME` and every `DOCKER_`, `COMPOSE_` and `XDG_` name are refused in `environment`, `command`, `entrypoint` and `healthcheck` whatever `HostEnv` holds; `$$` is the container's. The same names are refused where compose would fill them in by itself: an `environment` entry with no value (a bare name, a null), and in an `env_file`'s content a statement that is the name alone or a `$NAME` in a value (`envFile`; the file is read up to 1 MiB, a larger one is refused). A statement starts where compose's dotenv starts one: at each line and right after a quoted value on the same line, with `export` cut before any blank (`envFileHostNames` reads a superset: it does not read quotes).
- A compose file never mounts under the cell's trust directory, nor over name resolution.
- compose never pulls: an image it runs is the cell's own build or one the driver pulled (`PullImages`).

## Where new code goes
- A newly allowed compose key: its entry in the allowlist in `sandbox.go`, the same check in `canonical.go`, and a test of each.
- A new thing the cell forces on every service: a field of `Options`, its rewrite in `rewriteService`, its check in `verifyService`.

## Tests
- `go test ./internal/compose/sandbox` (pure). Each forced field has an `Apply` test and a `VerifyCanonical` test.

<!-- module-map:start (generated by scripts/runtime/module-docs.mjs; do not edit) -->

## Module map

Files (10, tests apart): `aliases.go`, `build.go`, `build_secrets.go`, `canonical.go`, `health.go`, `image.go`, `memplan.go`, `names.go`, `sandbox.go`, `stop_tmpfs.go`

Imports these Runtime modules:

- [`apps/runtime-cell/internal/claimlimits`](../../claimlimits/AGENTS.md)
- [`apps/runtime-cell/internal/machinetrust`](../../machinetrust/AGENTS.md)
- [`apps/runtime-cell/internal/yamlbound`](../../yamlbound/AGENTS.md)

Imported by:

- [`apps/runtime-cell/internal/agent`](../../agent/AGENTS.md)
- [`apps/runtime-cell/internal/buildfingerprint`](../../buildfingerprint/AGENTS.md)
- [`apps/runtime-cell/internal/drivers/dockergvisor`](../../drivers/dockergvisor/AGENTS.md)
- [`apps/runtime-cell/internal/drivers/microvm`](../../drivers/microvm/AGENTS.md)

<!-- module-map:end -->
