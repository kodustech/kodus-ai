# Licensing: who may use the Kody Runtime

> Status (checked against code 2026-12-07): implemented for the API gate, the plan check, the scheduled requesters, the web (it reads the gate through `GET /runtime/entitlement`) and the sandbox provider (`SANDBOX_PROVIDER=runtime`, per org).

The Runtime is a paid feature. An organization may use it when it is **released** to it (its stored release track is `alpha` while the Runtime is in alpha) **and licensed** to it (its plan is Teams or Enterprise, as for the other paid features). At GA the release check drops out; the license stays.

## Where it is decided

| Piece | File | Edition |
|---|---|---|
| Port every entry point asks | `libs/runtime/api/domain/ports.ts` (`RUNTIME_RELEASE_GATE`) | open |
| Release-track check | `libs/runtime/api/infrastructure/release-track-runtime-release.gate.ts` | open |
| Licensed gate (release AND license) | `libs/ee/runtime/licensed-runtime-release.gate.ts` | EE |
| License read, per-org cache, outage rule | `libs/ee/runtime/licensed-runtime-entitlement.ts` | EE |
| Policy: which plans run it | `libs/ee/runtime/kody-runtime-plan.ts` | EE |
| Binding | `libs/runtime/api/runtime-release-gate.module.ts` (`RUNTIME_RELEASE_GATE` factory), imported by `RuntimeApiModule` and `SandboxModule` | open |
| Sandbox routing (`SANDBOX_PROVIDER=runtime`) | `libs/sandbox/infrastructure/providers/runtime-routed-sandbox.provider.ts` | open |
| HTTP door | `apps/api/src/controllers/runtime/runtime-release.guard.ts`, held to every route by `__tests__/runtime-release-guard-coverage.spec.ts` | open |
| The gate's answer for the web | `GET /runtime/entitlement` (`runtime-entitlement.controller.ts`, `GetRuntimeEntitlementUseCase`): `{ enabled, released }` (`released` is the release check alone, port `RUNTIME_RELEASE_TRACK`), not behind the guard, so `false` instead of 404 | open |
| Web: nav, /runtime routes, Usage tab, PR column | `apps/web/src/core/feature-gate/kody-runtime.ts` (`enabled` / `locked` / `hidden`) over `lib/services/runtime/entitlement.ts`; locked preview in `apps/web/src/app/(app)/runtime/_components/runtime-locked-preview.tsx`; an answer it cannot read hides the Runtime | open |

The EE folder holds the decision, not the Runtime: the Runtime's modules stay open, the parts a licensee must not edit are EE.

## What grants it

The same plans as heavy mode and Ultra review (`libs/ee/runtime/kody-runtime-plan.ts` delegates to `isTeamsOrEnterpriseTierAllowed`, `libs/ee/license/tier/`):

- Cloud: an active Teams or Enterprise plan (monthly or annual, BYOK or managed), and a trial.
- Self-hosted: a Kodus license key on a Teams or Enterprise plan.
- Not: free (`free_byok`), self-hosted without a key, a plan that is not active (expired, canceled, payment failed).

## Behavior

- Answers are kept per organization for 5 minutes; a plan change reaches every API replica within that time.
- License service unreachable (Cloud billing down): the last definite answer stands for up to 6 hours, then it denies. Nothing known: deny.
- The web reads `GET /runtime/entitlement` once per page request, in parallel with the layout's other calls, like the Cockpit:
  - `enabled: true`: the Runtime is open (nav entries with the Alpha badge, /runtime pages, PR list column, PR page, routing settings, Usage tab).
  - `released: true` without `enabled` (on the alpha track, no license granting it, including a license that cannot be read: `not_entitled` or `license_unavailable`): Proof and Environments stay in the nav and the command palette with a padlock, and /runtime renders the locked preview with the plan CTA (`See plans` in cloud, `Activate a license` self-hosted). The other Runtime surfaces stay off.
  - Neither, or an error: hidden; /runtime is a 404.
- A denial refuses new work only: routes 404, the PR trigger and the scheduled requesters skip, cell enrollment (`kcr_` minting) is refused, and a new code-review or custom-agent sandbox opens on the deployment's other provider (E2B with `API_E2B_KEY`, else local) instead of a Runtime cell; a sandbox already open stays where it is until it ends. A Run already accepted never asks again, so it finishes; enrolled cells keep renewing.
- A caller built without the gate opens nothing (the scheduled requesters, the pool controller, the PR trigger).
- Logs: `Kody Runtime is not licensed to this organization` with `metadata.reason` `not_entitled` (plan without the Runtime) or `license_unavailable`, once per org and reason.

## Self-hosted enforcement is contractual

The core is AGPL: an operator can edit the binding, the track column or run the hub and worker from env. As with the other EE features, the license terms govern that; the code keeps honest deployments correct and does not attempt obfuscation. In Cloud the enforcement is technical: Kodus runs the hub, the vault and the LLM gateway.

## Enabling an org

1. Release: `UPDATE organizations SET release_track = 'alpha' WHERE id = '<org uuid>';` (pilot-runbook section 2.1).
2. Plan: Teams or Enterprise (or a trial) in Cloud; a Teams or Enterprise license key self-hosted (UI or `KODUS_LICENSE_KEY`).
