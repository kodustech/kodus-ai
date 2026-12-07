# Licensing: who may use the Kody Runtime

> Status (checked against code 2026-12-07): implemented for the API gate, the license entitlement, the scheduled requesters, the web (it reads the gate through `GET /runtime/entitlement`) and the sandbox provider (`SANDBOX_PROVIDER=runtime`, per org). Billing's `entitlements` field (Cloud) is built in kodus-service-billing (`feat/org-entitlements`), not yet deployed.

The Runtime is a paid add-on. An organization may use it when it is **released** to it (its stored release track is `alpha` while the Runtime is in alpha) **and licensed** to it (its license grants `kody-runtime`). At GA the release check drops out; the license stays.

## Where it is decided

| Piece | File | Edition |
|---|---|---|
| Port every entry point asks | `libs/runtime/api/domain/ports.ts` (`RUNTIME_RELEASE_GATE`) | open |
| Release-track check | `libs/runtime/api/infrastructure/release-track-runtime-release.gate.ts` | open |
| Licensed gate (release AND license) | `libs/ee/runtime/licensed-runtime-release.gate.ts` | EE |
| License read, per-org cache, outage rule | `libs/ee/runtime/licensed-runtime-entitlement.ts` | EE |
| Policy: what grants it | `libs/ee/runtime/runtime-entitlement-policy.ts` | EE |
| Binding | `libs/runtime/api/runtime-release-gate.module.ts` (`RUNTIME_RELEASE_GATE` factory), imported by `RuntimeApiModule` and `SandboxModule` | open |
| Sandbox routing (`SANDBOX_PROVIDER=runtime`) | `libs/sandbox/infrastructure/providers/runtime-routed-sandbox.provider.ts` | open |
| HTTP door | `apps/api/src/controllers/runtime/runtime-release.guard.ts`, held to every route by `__tests__/runtime-release-guard-coverage.spec.ts` | open |
| The gate's answer for the web | `GET /runtime/entitlement` (`runtime-entitlement.controller.ts`, `GetRuntimeEntitlementUseCase`): `{ enabled }`, not behind the guard, so `false` instead of 404 | open |
| Web: nav, /runtime routes, Usage tab, PR column | `apps/web/src/core/feature-gate/kody-runtime.ts` over `lib/services/runtime/entitlement.ts`; an answer it cannot read hides the Runtime | open |

The EE folder holds the decision, not the Runtime: the Runtime's modules stay open, the parts a licensee must not edit are EE.

## What grants it

- Cloud, paid plan: an active Teams or Enterprise plan (monthly or annual, BYOK or managed) grants it, as it grants the other paid features (`libs/ee/license/tier/`). No grant needed.
- Self-hosted: the license key's `features` claim lists `kody-runtime` (`self-hosted-license.service.ts`, `entitlements`). Issue with `kodus-infra/scripts/aws/security/self_hosted_license_kms.sh issue-license --features kody-runtime,...`.
- Cloud, outside a paid plan: billing's `validate-org-license` returns `entitlements` containing `kody-runtime`, the union across the org's license rows (kodus-service-billing `feat/org-entitlements`).
- Never granted by a trial, the free plan, a self-hosted plan alone, or the catch-all `all` (the issuing script's default before the Runtime): a deploy must not hand a paid feature to a license that was not sold one.
- A license that is not valid (expired, cancelled, payment failed) grants nothing.

## Behavior

- Answers are kept per organization for 5 minutes; a grant or a revocation reaches every API replica within that time.
- License service unreachable (Cloud billing down): the last definite answer stands for up to 6 hours, then it denies. Nothing known: deny.
- The web shows the Runtime only on `enabled: true` from `GET /runtime/entitlement`, asked once per page request in parallel with the layout's other calls; an error hides it.
- A denial refuses new work only: routes 404, the PR trigger and the scheduled requesters skip, cell enrollment (`kcr_` minting) is refused, and a new code-review or custom-agent sandbox opens on the deployment's other provider (E2B with `API_E2B_KEY`, else local) instead of a Runtime cell; a sandbox already open stays where it is until it ends. A Run already accepted never asks again, so it finishes; enrolled cells keep renewing.
- A caller built without the gate opens nothing (the scheduled requesters, the pool controller, the PR trigger).
- Logs: `Kody Runtime is not licensed to this organization` with `metadata.reason` `not_entitled` or `license_unavailable`, once per org and reason.

## Self-hosted enforcement is contractual

The core is AGPL: an operator can edit the binding, the track column or run the hub and worker from env. As with the other EE features, the license terms govern that; the code keeps honest deployments correct and does not attempt obfuscation. In Cloud the enforcement is technical: Kodus runs the hub, the vault and the LLM gateway.

## Enabling an org

1. Release: `UPDATE organizations SET release_track = 'alpha' WHERE id = '<org uuid>';` (pilot-runbook section 2.1).
2. License: self-hosted, install a key that lists `kody-runtime` (UI or `KODUS_LICENSE_KEY`); Cloud, nothing on a paid Teams or Enterprise plan; any other org, grant `kody-runtime` in billing (`POST /api/billing/entitlements` with the admin token, `granted: true`; it clears billing's license cache).
