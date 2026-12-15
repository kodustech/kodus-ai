import * as fs from "fs";
import { join } from "path";

import { http } from "../lib/http.js";
import { stripComments } from "../lib/strip-comments.js";
import {
    NON_OWNER_ROLES,
    RbacRole,
    setupRbacOrg,
} from "../lib/rbac-provision.js";
import type { RunContext, Scenario, TargetContext } from "../lib/types.js";

// ---------------------------------------------------------------------------
// RBAC authorization matrix (full-stack, COMPREHENSIVE — backend).
//
// Replays the committed RBAC manifest
// (apps/api/src/controllers/__tests__/rbac-matrix.manifest.json) against a
// real, provisioned target, exercising JwtAuthGuard → PolicyGuard →
// PermissionsAbilityFactory over HTTP. The manifest is the SINGLE SOURCE OF
// TRUTH (same extractor as authorization-matrix.spec.ts); a jest drift-guard
// keeps it in sync, so this live test and the static grid can never disagree.
//
// IDEMPOTENT BY CONSTRUCTION (safe on shared QA, cannot touch other orgs):
//   - GET endpoints are read-only — fired for every role.
//   - Mutations (POST/PUT/PATCH/DELETE) are fired ONLY for roles the manifest
//     marks `deny`, asserting the 403 PolicyGuard returns BEFORE the handler
//     runs — so no mutation handler ever executes. The allow-side of mutations
//     is proven by the static manifest, never fired live.
//
// Tier-gated endpoints (Cockpit, SSO) sit behind a SEPARATE guard that 403s
// regardless of role when the org isn't licensed. OWNER is the canary: an owner
// 401/403 can only be a non-RBAC guard, so those endpoints are reported and
// skipped (never silently passed); if most are owner-blocked the run fails.
// ---------------------------------------------------------------------------

export type ManifestEntry = {
    key: string;
    httpMethod: string;
    urlPath: string;
    expected: Record<RbacRole, "allow" | "deny">;
};

// e2e scripts run with cwd = tests/e2e (see package.json).
const MANIFEST_PATH = join(
    process.cwd(),
    "..",
    "..",
    "apps",
    "api",
    "src",
    "controllers",
    "__tests__",
    "rbac-matrix.manifest.json",
);

function loadManifest(): ManifestEntry[] {
    return JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8")) as ManifestEntry[];
}

// Scheduled self-hosted matrix: the tested DOCKER image is the newest
// PUBLISHED release, but the committed RBAC manifest always reflects main.
// Any endpoint added since the last release is absent from the image, so the
// live probe gets 404 (route doesn't exist yet) instead of the manifest's
// expected 403. That is a "not yet released" gap, not an RBAC regression.
// PR / release-train runs test an image built from the same commit as the
// manifest, where a 404 is a real mismatch and must keep failing. The cron
// sets RBAC_ALLOW_MISSING_ROUTE=1 to permit this one narrow case; every other
// workflow leaves it unset so genuine regressions still fail (#1696).
const ALLOW_MISSING_ROUTE =
    process.env.RBAC_ALLOW_MISSING_ROUTE === "1";

// Kody Runtime routes sit behind a guard that runs BEFORE PolicyGuard and
// answers 404 to every role: RuntimeReleaseGuard when the Runtime is not open
// to the org (not released or not licensed), RuntimeOncallGuard when the
// caller is not on the on-call list. On such an org the live probe cannot
// reach the RBAC verdict, so these routes are reported, and their 404 is still
// asserted (no role may get through), instead of being held to 403. On an org
// the Runtime is open to, the release-gated routes are asserted as usual.
const CONTROLLERS_DIR = join(
    process.cwd(),
    "..",
    "..",
    "apps",
    "api",
    "src",
    "controllers",
);

export type RuntimeGate = "release" | "oncall";

function controllerFiles(dir: string): Map<string, string> {
    const out = new Map<string, string>();
    for (const name of fs.readdirSync(dir)) {
        const full = join(dir, name);
        if (fs.statSync(full).isDirectory()) {
            if (name === "__tests__" || name === "node_modules") continue;
            for (const [k, v] of controllerFiles(full)) out.set(k, v);
        } else if (name.endsWith(".controller.ts")) {
            out.set(name, full);
        }
    }
    return out;
}

/** Guard names passed to `@UseGuards(...)` in a controller's code (not its comments or strings). */
export function appliedGuards(source: string): Set<string> {
    const guards = new Set<string>();
    for (const m of stripComments(source, { blankStrings: true }).matchAll(/@UseGuards\(([^)]*)\)/g)) {
        for (const name of m[1].split(",")) {
            const id = name.trim();
            if (id) guards.add(id);
        }
    }
    return guards;
}

/** Which Runtime gate (if any) guards each manifest entry's controller. */
export function runtimeGates(
    manifest: ManifestEntry[],
    dir = CONTROLLERS_DIR,
): Map<string, RuntimeGate> {
    const files = controllerFiles(dir);
    const byFile = new Map<string, RuntimeGate | null>();
    const gates = new Map<string, RuntimeGate>();
    for (const entry of manifest) {
        const file = entry.key.split("#")[0];
        if (!byFile.has(file)) {
            const path = files.get(file);
            const guards = path
                ? appliedGuards(fs.readFileSync(path, "utf8"))
                : new Set<string>();
            byFile.set(
                file,
                guards.has("RuntimeOncallGuard")
                    ? "oncall"
                    : guards.has("RuntimeReleaseGuard")
                      ? "release"
                      : null,
            );
        }
        const gate = byFile.get(file);
        if (gate) gates.set(entry.key, gate);
    }
    return gates;
}

/**
 * Whether the entitlement answer says the Runtime is open to the org. Anything
 * but a 200 with a boolean `enabled` is unknown, and unknown must not be read
 * as closed: that would skip the 403 checks on every release-gated route.
 */
export function runtimeOpenFrom(status: number, body: unknown): boolean {
    const b = body as { enabled?: unknown; data?: { enabled?: unknown } } | undefined;
    const enabled = b?.enabled ?? b?.data?.enabled;
    if (status !== 200 || typeof enabled !== "boolean") {
        throw new Error(
            `GET /runtime/entitlement answered ${status} with enabled=${JSON.stringify(enabled)}; cannot tell whether the Runtime gate is open`,
        );
    }
    return enabled;
}

async function runtimeOpenToOrg(
    target: TargetContext,
    ownerToken: string,
): Promise<boolean> {
    const res = await http(`${target.apiBaseUrl}/runtime/entitlement`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
        timeoutMs: 20_000,
    });
    return runtimeOpenFrom(res.status, res.body);
}

// Replace `:param` segments with a throwaway value so the request reaches the
// guards. PolicyGuard runs before validation, so a downstream 400/404 on a
// dummy id still reflects "allowed by policy" (not 401/403).
function concreteUrl(urlPath: string): string {
    return urlPath.replace(/:[A-Za-z0-9_]+/g, "1");
}

async function hit(
    target: TargetContext,
    entry: ManifestEntry,
    token: string,
): Promise<number> {
    // SSE endpoints are GET over HTTP; the guard runs before the stream opens,
    // so a denied role still gets a clean 403. They're classified non-GET below
    // (deny-only), so the allow-side never streams.
    const verb = (entry.httpMethod === "SSE" ? "GET" : entry.httpMethod) as
        | "GET"
        | "POST"
        | "PUT"
        | "PATCH"
        | "DELETE";
    const res = await http(`${target.apiBaseUrl}${concreteUrl(entry.urlPath)}`, {
        method: verb,
        headers: { Authorization: `Bearer ${token}` },
        body: verb === "GET" ? undefined : {},
        timeoutMs: 20_000,
    });
    return res.status;
}

// Guards run before handlers. With a definitely-invalid bearer token the
// JwtAuthGuard answers 401 when a route EXISTS (it is found and rejects the
// token) and the router answers 404 when it is ABSENT. Either way no handler
// runs, so this probe has zero side effects. Used to confirm a 404 is a
// genuine release gap rather than a normal handler-level 404 (a denied
// mutation that shouldn't have reached the handler at all, or — on the GET
// side — an allowed request whose dummy :param id has no matching resource,
// the same "downstream 404 still reflects allowed by policy" case the owner
// canary already tolerates for every other status) (#1696, rbac:146).
const UNAUTHENTICATED_PROBE_TOKEN = "orca-rbac-probe-invalid-token";

async function routeExists(
    target: TargetContext,
    entry: ManifestEntry,
): Promise<boolean> {
    const status = await hit(target, entry, UNAUTHENTICATED_PROBE_TOKEN);
    return status !== 404;
}

export const rbacAuthorization: Scenario = {
    id: "rbac-authorization",
    title: "RBAC: every gated endpoint enforces the manifest verdict per role",
    priority: "P0",
    appliesTo: {
        target: ["cloud", "self-hosted"],
        provider: ["github", "github-app"], // RBAC is provider-agnostic; one provider suffices
        license: ["trial", "paid", "license-paid"],
    },
    timeoutSec: 900,
    async run(ctx: RunContext) {
        const manifest = loadManifest();
        ctx.assert(
            manifest.length > 30,
            `manifest looks empty (${manifest.length}) — regenerate with UPDATE_RBAC_MANIFEST=1`,
        );

        const { sessions } = await setupRbacOrg(ctx);
        const tokenOf = (role: RbacRole) =>
            sessions.find((s) => s.role === role)!.accessToken;

        const failures: string[] = [];
        const tierSkipped: string[] = [];
        // Distinct missing endpoints (deduped — a mutation can add a 404 per
        // deny-role, up to 3x, which must not inflate the gap ratio below).
        const missingEndpoints = new Set<string>();
        const releaseGapSkipped: string[] = [];
        let asserted = 0;
        let mutationAllowDeferred = 0;
        let getCount = 0;

        const gates = runtimeGates(manifest);
        const runtimeOpen = await runtimeOpenToOrg(ctx.target, tokenOf("owner"));
        const runtimeGated: string[] = [];

        for (const entry of manifest) {
            const gate = gates.get(entry.key);
            if (gate === "oncall" || (gate === "release" && !runtimeOpen)) {
                // The Runtime gate answers before PolicyGuard. Deny-roles only
                // (mutations stay side-effect free) and every role on GET must
                // still be refused; 404 is the gate, 403 would be PolicyGuard.
                const roles =
                    entry.httpMethod === "GET"
                        ? NON_OWNER_ROLES
                        : NON_OWNER_ROLES.filter((r) => entry.expected[r] === "deny");
                // A 404 counts as the gate only if the route exists: a removed
                // route answers 404 too. Checked once per route, on first 404.
                let exists: boolean | undefined;
                for (const role of roles) {
                    const status = await hit(ctx.target, entry, tokenOf(role));
                    if (status === 404) {
                        exists ??= await routeExists(ctx.target, entry);
                        if (!exists) {
                            failures.push(
                                `${entry.httpMethod} ${entry.urlPath} is in the manifest but the API has no such route (404 without a token too)`,
                            );
                            break;
                        }
                    } else if (status !== 403) {
                        failures.push(
                            `${role} got ${status} on ${entry.httpMethod} ${entry.urlPath} behind the closed Runtime ${gate} gate (expected 404 or 403)`,
                        );
                    }
                    asserted++;
                }
                runtimeGated.push(`${entry.httpMethod} ${entry.urlPath} (${gate})`);
                continue;
            }
            // Mutations: fire ONLY deny-roles and assert the pre-handler 403
            // (zero side effect, idempotent). Allow-side is static-only.
            if (entry.httpMethod !== "GET") {
                for (const role of NON_OWNER_ROLES) {
                    if (entry.expected[role] !== "deny") {
                        mutationAllowDeferred++;
                        continue;
                    }
                    const status = await hit(ctx.target, entry, tokenOf(role));
                    if (status === 404 && ALLOW_MISSING_ROUTE) {
                        // Endpoint added on main but not yet in the released
                        // image (scheduled-matrix-only narrow case #1696).
                        // Confirm the route is genuinely absent first — a route
                        // that EXISTS but denied a deny-role 404 instead of 403
                        // must stay a real failure (rbac:146).
                        if (await routeExists(ctx.target, entry)) {
                            failures.push(
                                `${role} should be DENIED on ${entry.httpMethod} ${entry.urlPath} (expected 403, got ${status} — route exists, this is not a release gap)`,
                            );
                            continue;
                        }
                        const key = `${entry.httpMethod} ${entry.urlPath}`;
                        missingEndpoints.add(key);
                        releaseGapSkipped.push(
                            `${role} DENIED ${key} (404 — route not in tested release image)`,
                        );
                        continue;
                    }
                    if (status !== 403) {
                        failures.push(
                            `${role} should be DENIED on ${entry.httpMethod} ${entry.urlPath} (expected 403, got ${status})`,
                        );
                    }
                    asserted++;
                }
                continue;
            }

            // GET (read-only). OWNER canary skips non-RBAC (tier) guards.
            getCount++;
            const ownerStatus = await hit(ctx.target, entry, tokenOf("owner"));
            if (ownerStatus === 404 && ALLOW_MISSING_ROUTE) {
                // Route added on main but absent from the released image
                // (scheduled-matrix-only narrow case #1696). Confirm the route
                // is genuinely absent first — a route that EXISTS but 404s for
                // owner (e.g. the dummy :param id has no matching resource,
                // same as any other allowed GET) must fall through to the
                // normal checks below instead of skipping this endpoint's RBAC
                // verification entirely. The GET analogue of rbac:146.
                if (!(await routeExists(ctx.target, entry))) {
                    missingEndpoints.add(`GET ${entry.urlPath}`);
                    releaseGapSkipped.push(
                        `GET ${entry.urlPath} (404 — route not in tested release image)`,
                    );
                    continue;
                }
            }
            if (ownerStatus === 401 || ownerStatus === 403) {
                tierSkipped.push(
                    `${entry.httpMethod} ${entry.urlPath} (owner ${ownerStatus})`,
                );
                continue;
            }

            for (const role of NON_OWNER_ROLES) {
                const status = await hit(ctx.target, entry, tokenOf(role));
                const expected = entry.expected[role];
                if (expected === "deny" && status !== 403) {
                    failures.push(
                        `${role} should be DENIED on ${entry.httpMethod} ${entry.urlPath} (expected 403, got ${status})`,
                    );
                } else if (
                    expected === "allow" &&
                    (status === 401 || status === 403)
                ) {
                    failures.push(
                        `${role} should be ALLOWED on ${entry.httpMethod} ${entry.urlPath} (got ${status})`,
                    );
                }
                asserted++;
            }
        }

        if (tierSkipped.length) {
            console.log(
                `[rbac] ${tierSkipped.length} GET endpoint(s) skipped — owner blocked by a non-RBAC guard (org not tier-unlocked?):\n  ${tierSkipped.join("\n  ")}`,
            );
        }
        if (runtimeGated.length) {
            console.log(
                `[rbac] ${runtimeGated.length} Runtime endpoint(s) behind a gate that answers before PolicyGuard (Runtime open to this org: ${runtimeOpen}) — asserted refused (404/403), RBAC verdict covered by the static manifest spec:\n  ${runtimeGated.join("\n  ")}`,
            );
        }
        if (releaseGapSkipped.length) {
            console.log(
                `[rbac] ${releaseGapSkipped.length} manifest endpoint(s) 404 (not in tested release image) — tolerated because RBAC_ALLOW_MISSING_ROUTE=1 (scheduled matrix tests the last published release against a main-refreshed manifest):\n  ${releaseGapSkipped.join("\n  ")}`,
            );
        }
        console.log(
            `[rbac] live verdicts asserted: ${asserted} (all GET allow/deny + every mutation deny). Mutation allow-side (${mutationAllowDeferred}) is static-only, so the run stays idempotent.`,
        );

        ctx.assert(
            failures.length === 0,
            `RBAC mismatches (${failures.length}):\n  ${failures.join("\n  ")}`,
        );
        // Safety: the release-gap tolerance exists for the NARROW case of a
        // handful of endpoints added since the last release. If most endpoints
        // 404, that's a misprovisioned image (wrong tag), not a gap — fail so
        // the cron can't report green against a broken target (#1696). The
        // guard counts DISTINCT missing endpoints (one per route), not the
        // per-deny-role 404s, so the ratio can't be inflated (rbac:170).
        ctx.assert(
            !ALLOW_MISSING_ROUTE ||
                missingEndpoints.size <= manifest.length / 2,
            `RBAC_ALLOW_MISSING_ROUTE=1 was set but ${missingEndpoints.size}/${manifest.length} endpoints 404 — the tested image is likely the wrong tag, not a release gap.`,
        );
        ctx.assert(
            getCount > 0 && tierSkipped.length < getCount / 2,
            `Over half the GET endpoints (${tierSkipped.length}/${getCount}) had owner blocked — the test org is not trial/licensed, so tier-gated RBAC was NOT validated. Run against a trial (fresh cloud) or licensed target.`,
        );

        return {
            endpoints: manifest.length,
            cellsAsserted: asserted,
            mutationAllowDeferred,
            tierSkipped: tierSkipped.length,
        };
    },
};

export default rbacAuthorization;
