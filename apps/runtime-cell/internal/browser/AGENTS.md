# apps/runtime-cell/internal/browser

Browser probes (ADR-071) in the cell's browser runner: a Kodus image, pinned by digest, that a driver starts per probe round on the claim network. This package checks the probe's closed step list, hands the runner its job, reads back one tar stream within fixed bounds, redacts the text artifacts with the claim's redactor, and diffs each screenshot against the baseline round's. It runs in the cell process, called by `internal/agent`; the runner itself is `browser-runner/` (Playwright).

## Owns
- `browser.go` `Check`: the closed list (S-31) before any container starts: one kind per step, paths on the app, no internal selector engine, a plain key name, no role, and the test-user `login` (docs/runtime/environment-login.md) held to the same rules (`checkLogin`; the runner's twin is `browser-runner/login-check.mjs`). `Job` (carries `PrivacyMask`: the account email the runner hides in every recorded page, `browser-runner/privacy-mask.mjs`; never logged), `Session` (bounded by `MaxSession`, so the video is too), `AppHost` (the page's address, a `.localhost` name so plain http is a secure context) and `DialHost` (what Chromium dials for it); the runner's twin is `browser-runner/app-host.mjs`.
- `capture.go` `Capture.Run`: one round: the runner, the tar stream held to the design's bounds, the HAR and trace scanned and refused or trimmed when they carry a credential, the console and network clipped to fit a `step.result` frame, the baseline screenshots read by signed GET without redirects.
- `explore.go` `Explorer.Run`, `CheckExploreRequest`: the same isolated runner for exploration; it returns no probe result, coverage or artifacts, and its observations never enter the replay gate.
- `network.go` `NetworkFor`, `PickServices`, `ServiceHost`, `ServiceLister`: the job's closed map of the claim's services (the lister is `Capture.Services` / `Explorer.Services`, wired from `agent.Config.BrowserServices`, which `cmd/cell/wire.go` sets to the docker-gvisor `BrowserRunner`; never discovered by asserting the `Runner`, `internal/archrules`; nil: the target service alone), so a page reaches every service of its own environment as on a developer's machine. A service is named `<service>.svc.kody.internal` in the runner (the driver writes one `--add-host` per service `PickServices` picks; the page never sees that name). A loopback port P means, in order: the service whose compose `ports:` publishes host port P (container port it maps to), the one exposed http service listening on P, else the target service at P (the runner's fallback, so not listed). A port two exposed services share, a service that is not up and a port outside 1-65535 are not routed. At most 64 services and 64 loopback routes, lowest ports first. `Requests` (the route log) still counts only the target's host:port: a `RequestLogEntry` has no service, so other services' routes would be read as the target's; their calls stay in the network list and the HAR. A static file the app served is not in the network list; the runner reports it apart (`servedFiles`) and it counts in `Requests` only, so a route that answers an `<img>` is covered.
- `pixeldiff.go` `Diff`, `PixelDiff.Ratio`, `EncodePNG`, `DefaultTolerance`.
- The ports it is given: `Runner` (`ErrJobRefused` is the runner's exit 2) and `Redactor`.
- Why a round could not play (`refusal.go`): `NetworkRefusedError` (the runner's exit 20 and up, one status per network denial category, in the order of the runner's `NETWORK_DENIAL_CATEGORIES`, which a test keeps equal; it is also an `ErrJobRefused`) and `RunnerError` (unavailable, crashed, deadline). The category is a closed word: never the page's URL, query, header or body.

## Does not own
- Starting the runner container: the driver (`internal/drivers/dockergvisor/browser.go` `BrowserRunner`).
- Uploading artifacts with their grant and the claim's evidence: `internal/agent`, `internal/agent/evidence`.
- What a pixel difference means for the verdict: `libs/runtime/gate` (pixel-only differences never fail a check).

## Rules and limits
- Images and video cannot be redacted: the runner only ever sees the environment's seed data.
- Nothing here takes page script from the probe: the steps are checked against the closed list here and again in the runner (`browser-runner/steps.mjs`). A change to the list is a change to both. The same goes for the service map (`network.go` and `browser-runner/service-routes.mjs`): a name that is not in the closed map, https, a credentialed URL and a WebSocket to another service stay terminal in the guard.
- The `login` values are masked in the round by `withLogin` (`Capture.Run`); the runner signs in on an unrecorded context and keeps no trace for a logged-in round.
- Every artifact has a bound: screenshot dimensions and decode memory before a diff, a trace's uncompressed size (a zip bomb stops there), the result within one frame.

## Where new code goes
- A new step kind: `libs/runtime/protocol` first, then `Check`, then `browser-runner/steps.mjs`, with a refusal case in `capture_test.go`.

## Tests
- `go test ./internal/browser` (a fake `Runner` and tar streams). `smoke_test.go` and `modes_smoke_test.go` run the real runner image behind the `dockersmoke` tag.

<!-- module-map:start (generated by scripts/runtime/module-docs.mjs; do not edit) -->

## Module map

Files (9, tests apart): `browser.go`, `capture.go`, `explore.go`, `login.go`, `network.go`, `pixeldiff.go`, `refusal.go`, `rotated.go`, `subresources.go`

Imports these Runtime modules:

- [`apps/runtime-cell/internal/observer`](../observer/AGENTS.md)
- [`apps/runtime-cell/internal/protocol`](../protocol/AGENTS.md)
- [`apps/runtime-cell/internal/redact`](../redact/AGENTS.md)

Imported by:

- [`apps/runtime-cell/internal/agent`](../agent/AGENTS.md)
- [`apps/runtime-cell/internal/drivers/dockergvisor`](../drivers/dockergvisor/AGENTS.md)

<!-- module-map:end -->

## Login mode (login.go)

`RunLogin` sends the runner `mode: login` with the already-swapped script and `secretFills` (the runner checks the element before typing a secret: password only into `input[type=password]`). Context nothing records. Reads `session.json` only here. `Request.StorageState`, `Explorer.StorageState` start the recorded/explored context from an open session; a probe with a role and no state is refused.
