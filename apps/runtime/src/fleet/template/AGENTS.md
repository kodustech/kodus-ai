# apps/runtime/src/fleet/template

The environment template on agent37 (docs/runtime/host-providers.md §8.2): a provider's saved snapshot per environment and pool, made from a setup host that booted only the default branch (S-52), holding the cell, the baked images and the seeded data. A perRun Run host starts `from` it.

## Owns
- `setup-host.ts` `SetupHost`, its `BakeProbe` and `HostSealer` ports.
- `build-template.ts` `buildEnvironmentTemplate` and the `SetupHostPort` it drives: boot a setup host from the environment's previous template (or the cell base), wait for the bake, seal, save, record, replace the older template, destroy the setup host.
- `template-freshness.ts` `staleReason`, `refreshFingerprintOf`: the freshness bound.
- `template-store.ts` `PgTemplateStore` (`runtime_env_templates`) and `StoreTemplateResolver` (what a Run host starts from).
- `template-name.ts` `templateNameOf`: `kodus-env-<org-hash>-<env-hash>-<fingerprint>`, within the provider's 63-character names.

## Does not own
- Running the setup on the host: the worker's setup workflow, through the hub, as for any cell.
- The saved-snapshot calls: the provider's `images` (`../providers/agent37/agent37-provider.ts`).

## Rules and limits
- Only orgs in the pool's admission list: customer data at rest in agent37 needs legal sign-off first.
- Never a PR's code: the bake must report the default branch and the requested fingerprint, or nothing is saved.
- The saved disk holds no identity: the seal step removes the key, the certificate, the token file and `/tmp` before the save.
- The setup host is destroyed whatever happens; a failed save keeps the older template.
- `SetupHost.waitForRoom`: before it makes its VM, a build's setup host waits for room in the account (`provider.quotas().canStart`, default 60 x 30 s, `template.waiting_for_room`); past it the build ends `quota_exceeded` (`no_room`). A quota read that fails does not block the build.
- `setup-host.ts` is the live `SetupHostPort`: boot (token bound to `template:<org>/<env>`, `from` the cell base), wait (`SetupRecordBakeProbe`, `bake-probe.ts`, over the setup record), seal (a `HostSealer` port, then the cell is retired at the hub), destroy. The hub places a setup request that carries `boundKey: template:<org>/<env>` only on the cell bound to that key, and that cell takes nothing else.
- `template-trigger.ts`: `TemplateBuildTrigger` starts a build on a Run's demand with no ready template (through `TriggeringTemplateResolver`; the Run boots from the cell base meanwhile) and on `onSetupFinished`; one build per environment at a time. `RequestingSetupHost` asks the setup request path for the setup after boot (`TemplateSetupRequester`). `runtime-fleet.module.ts` builds templates only when `FLEET_HOST_SEALER` and `FLEET_TEMPLATE_SETUP_REQUESTER` are provided; otherwise a Run host starts from its class's cell base (`agent37.base`) and builds cold.
- A build starts from the environment's previous ready template (`TemplateStore.readyName` on the pool's cell base, and the snapshot still ready at the provider) and falls back to the cell base when there is none, it is of another base, or creating the host from it fails (`SetupHost.boot`, retried with a client token of its own). `BuildTemplateResult.source` (`template` or `base`) goes into the `template.built` log. Only images, build cache and build state carry over: the cell adopts the previous catalog, and a setup claim never restores the previous bake's data (docs/runtime/host-providers.md §8.2). The replaced snapshot is deleted after the new template is promoted and the setup host created from it is destroyed, never before; a failed delete is logged `template.retire_failed`. A build that started from the template and failed stores its failure ending in `@template` (`TEMPLATE_SOURCED_FAILURE`); `TemplateStore.lastFailure` shows it to the next attempt, which starts from the cell base.
- A throw from any build step records the template row `failed` (`build_error:<cause>`); the setup host is still destroyed. A `ProviderError` of kind `unauthorized` (the account's credentials refused) is `provider_blocked:<code>` instead, and `holds` backs that fingerprint off for `PROVIDER_BLOCKED_BACKOFF_HOURS` (2), not 30 minutes: another try sooner pays a setup host for the same refusal. A `quota_exceeded` (a plan limit, such as the memory awake at once, which can pass) backs off as any failure. A failed row backs off only its own cell base: a failure on a former base never blocks the first build on the new one. A retired snapshot a ready or building row of another pool still names is never deleted (`TemplateStore.nameInUse`; a template name carries no pool).
- A Run's demand (`TemplateBuildTrigger.onDemand`) checks `holds` like the rebuild pass before it starts a build (`template.held` when it does not): without it, every Run of an environment whose build kept failing paid a new setup host. A freshness refresh is the rebuild pass's own decision and is not checked again.
- The cell base (`kodus-cell-<release>-<backend>`) is made outside runtime-fleet, once per cell release: the host recipe by `scripts/runtime/dev-agent37/build-cell-base.sh` on an agent37 VM created with no `KODUS_ENROLL`, `cell preflight` passing, never enrolled, saved as a template; then named in the pool file and applied with `runtime-fleet apply`.

- `fleet-template-trigger.ts` `fleetTemplateTrigger`: the trigger as the fleet wires it. It reads the environment's own setup (`runtime_environment_setups`, by environment id); a template build's setup record (`runtime_template_setups`, by setup key) is only the bake probe's. Handing the trigger the template-setup store finds nothing and no template is ever built (Runs on agent37 then fail `environment_not_prepared`).
- `template-rebuild.ts` `TemplateRebuildPass`: the fleet cannot hear a setup finish (it runs in runtime-worker), so every minute, under the lock `fleet.template_rebuild`, it reads the active default-branch setups of the last 24 h (`setup-candidates-store.ts` `PgSetupCandidates`), skips template builds' own setups (`template:` key), and calls `onSetupFinished` for those whose fingerprint no template holds on an admitting agent37 perRun pool (`TemplateStore.holds`: ready, building, failed in the last 30 min (`TEMPLATE_FAILURE_BACKOFF_MS`), or refused by the provider's account in the last 2 h; failed rows of the pool's cell base only).
- Watchdog (`template-watchdog.ts` `staleBuild`, run first in every `TemplateRebuildPass` run): a build lives only in the fleet process that started it, so a restart leaves its row `building` and `holds` kept it for 3 h. The pass ends a `building` row as `failed` with `watchdog:<reason>` (`TemplateStore.failStale`, only while the row still names that setup host) when the pool's cell base changed (`cell_base_changed`), when past a 15 min boot grace the provider lists no live host with its `setup_host_id` (`setup_host_gone`; setup hosts are never in `runtime_hosts`), or past 150 min (`build_timeout`). `holds` does not back off from a `watchdog:` failure and a `building` row of another cell base holds nothing, so the same pass builds it again.
- Stranded snapshots (migration 67, `snapshot_gone_at`): a replaced template's snapshot whose delete failed, and the one a failed build may have saved, stayed at agent37 with nothing to delete them, each holding a saved snapshot and its storage charge. `buildEnvironmentTemplate` marks a retired snapshot gone once its delete succeeds; `TemplateRebuildPass` deletes up to `STRANDED_PER_PASS` (5) of the rest per pass (`TemplateStore.strandedSnapshots`: replaced or failed rows untouched for an hour, never a name a ready or building row of any pool names, since a template name carries no pool) and marks them; a failed delete is tried again on a later pass (`template.stranded_delete_failed`). The pass logs `template.snapshots_saved` with the count the templates hold whenever it changes. `begin` clears the mark when a row is taken over.
- A template that turns ready (`TemplateBuildTrigger`, a build that ended `ok` and was not `reused`) asks for a baseline suite run of the environment's main commit (`SuiteBaselineRequester`, `PgSuiteBaselineRequests` in `shared/persistence`), only when the setup record's recipe declares a `suite` whose `baseline` is not `false` and names the commit. A request that cannot be recorded is logged (`template.baseline_request_failed`) and never undoes the template. The fleet only records the request; the product turns the queued ones into `RuntimeSuiteRequested`.
- The seal waits for the bake: the setup claim is released once its bake is acked, minutes before the cell has exported and recorded the images, and a seal then stopped the cell mid-bake (dev, 2026-11-26: a template saved with an empty catalog, every host made from it built cold). The cell refuses `cell.seal` while a bake is in progress (`bake_running`) or a claim is live (`claim_live`); the hub client turns those into `seal_busy_<code>` and `HubHostSealer` asks again every 10 s for up to 30 minutes.
- The seal also tells whether the template will hold anything (feature `bakeOutcome`; dev 2026-11-26 and 2026-11-29, empty templates). A bake the cell accepted that then ended with no image makes the cell refuse `cell.seal` with `bake_failed_<reason>` (`timeout`, `cleanup_pending`, `error`; it also sends `image.bake_failed`, which the hub logs as `bake.failed`): the build ends `bake_failed:<reason>` before the save and promotes nothing. The seal's ack carries `bakeImagesKept` (tarballs the saved disk keeps) and `bakeImagesWanted` (images the bake catalog names); when the setup's record holds the bake's image (`BakeState.baked`) and the cell kept 0 of more than 0 wanted, the build ends `template_empty:wanted_<n>` before `images.save`/`promote`, so the previous good template stays. A cell or hub that does not say (no `bakeOutcome`) gets the old behaviour.
- A build's failure cause is a short code (`causeOf`): the hub client throws `seal_refused_<status>`, `connection_refused_<status>`, `hub_timeout`, `hub_unreachable`, `hub_bad_answer`; the sealer `seal_timeout`, or `seal_busy_timeout` when the cell stayed busy; `bake_failed:<reason>` and `template_empty:wanted_<n>` as above.

- The template's key (docs/runtime/host-providers.md §8.2.2) is `bakeFingerprintOf` (`bake-probe.ts`): a multi-repository setup's refs digest, else the recipe digest with the product's build-inputs digest (`libs/runtime/run/build-inputs.ts`), else the commit and the recipe. The bake must report the key (`inputKey`), not the row's fingerprint. A main push that only changes source keeps the template.
- Freshness (`template-freshness.ts`): `TemplateRebuildPass` rebuilds a ready template of an unchanged key past `templateFreshness` (`RUNTIME_FLEET_TEMPLATE_MAX_AGE_DAYS`, `RUNTIME_FLEET_TEMPLATE_MAX_MAIN_COMMITS`) as a row of its own (`refreshFingerprintOf`, `input_key` = the key), so the older template serves until it is promoted. `TemplateStore.holds`, `readyOfKey`, `noteMain` and `refreshInFlight` look rows up by `input_key` (the fingerprint for a row from before migration 64). Never make a refresh reuse the key's own row: the ready template would stop serving while it builds.
- `TemplateBuildTrigger.onMainKept`: a main commit whose template is kept still asks for its baseline suite run, while a ready template exists.
- `kept-build-hosts.ts` (`runtime_kept_build_hosts`, migration 69) and `kept-build-hosts-sweep.ts`: with `perRun.keepBuildHost` a good build's setup host is released at the hub, stopped, awaited `stopped` and kept per organization, environment and pool; the next build takes it (`take` is the arbiter), resumes it with a new hub id and a fresh bootstrap, and a resume that fails ends the build with a `watchdog:` failure. Specs: `kept-build-hosts.spec.ts`. docs/runtime/host-providers.md 8.2.3.

## Where new code goes
- A new reason to build a template goes in `template-rebuild.ts` or the trigger, not in the worker.

## Tests
- `build-template.spec.ts`, `setup-host.spec.ts`, `bake-probe.spec.ts` (the key rule, by tables) and `template-freshness.spec.ts` (fakes); `template-rebuild.spec.ts` (fakes); `template-store.integration.spec.ts` (real Postgres; also the rebuild pass's SQL).

<!-- module-map:start (generated by scripts/runtime/module-docs.mjs; do not edit) -->

## Module map

Files (15, tests apart): `bake-probe.ts`, `build-template.ts`, `fleet-template-trigger.ts`, `hub-host-sealer.ts`, `kept-build-hosts-sweep.ts`, `kept-build-hosts.ts`, `pg-template-setup-requester.ts`, `setup-candidates-store.ts`, `setup-host.ts`, `template-freshness.ts`, `template-name.ts`, `template-rebuild.ts`, `template-store.ts`, `template-trigger.ts`, `template-watchdog.ts`

Imports these Runtime modules:

- [`apps/runtime/src/fleet`](../AGENTS.md)
- [`apps/runtime/src/shared`](../../shared/AGENTS.md)
- [`apps/runtime/src/shared/persistence`](../../shared/persistence/AGENTS.md)
- [`libs/runtime/environment`](../../../../../libs/runtime/environment/AGENTS.md)
- [`libs/runtime/fleet`](../../../../../libs/runtime/fleet/AGENTS.md)
- [`libs/runtime/placement`](../../../../../libs/runtime/placement/AGENTS.md)
- [`libs/runtime/protocol`](../../../../../libs/runtime/protocol/AGENTS.md)
- [`libs/runtime/run`](../../../../../libs/runtime/run/AGENTS.md)
- [`libs/runtime/run/adapters`](../../../../../libs/runtime/run/adapters/AGENTS.md)

Imported by:

- [`apps/runtime/src/fleet`](../AGENTS.md)

<!-- module-map:end -->
