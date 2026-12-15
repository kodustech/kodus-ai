import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import {
    appliedGuards,
    runtimeGates,
    runtimeOpenFrom,
    type ManifestEntry,
} from "../../scenarios/rbac-authorization.js";
import { stripComments } from "../strip-comments.js";

const REPO = resolve(import.meta.dirname, "..", "..", "..", "..");
const CONTROLLERS = resolve(REPO, "apps", "api", "src", "controllers");
const manifest = JSON.parse(
    readFileSync(resolve(CONTROLLERS, "__tests__", "rbac-matrix.manifest.json"), "utf8"),
) as ManifestEntry[];

// A Runtime guard answers 404 before PolicyGuard on an org the Runtime is not
// open to; the live RBAC probe must know which routes sit behind one.
test("rbac-authorization: Runtime routes are classified by the guard their controller uses", () => {
    const gates = runtimeGates(manifest, CONTROLLERS);
    const gateOf = (key: string) => gates.get(key);

    assert.equal(gateOf("runtime-audit.controller.ts#list"), "release");
    assert.equal(gateOf("team-cli-key-repositories.controller.ts#setRepositories"), "release");
    assert.equal(gateOf("runtime-ops.controller.ts#stopRuntimeGlobally"), "oncall");

    for (const e of manifest) {
        const gate = gates.get(e.key);
        if (e.urlPath.startsWith("/internal/runtime/ops")) assert.equal(gate, "oncall", e.key);
        // Every non-Runtime route keeps the plain 403 assertion.
        if (!e.urlPath.includes("runtime") && !e.key.startsWith("team-cli-key-repositories")) {
            assert.equal(gate, undefined, `${e.key} should not be treated as Runtime-gated`);
        }
    }
});

// A guard named only in a comment or a string does not guard anything.
test("rbac-authorization: only guards passed to @UseGuards count", () => {
    const src = [
        "// @UseGuards(RuntimeOncallGuard)",
        "/* Not behind `RuntimeReleaseGuard`: answers false. */",
        'const note = "@UseGuards(RuntimeReleaseGuard)";',
        "@UseGuards(JwtAuthGuard, PolicyGuard)",
        "class A {}",
    ].join("\n");
    assert.deepEqual([...appliedGuards(src)].sort(), ["JwtAuthGuard", "PolicyGuard"]);
    assert.deepEqual(
        [...appliedGuards("@UseGuards(RuntimeCliOrJwtGuard, RuntimeReleaseGuard, PolicyGuard)")],
        ["RuntimeCliOrJwtGuard", "RuntimeReleaseGuard", "PolicyGuard"],
    );
    const entitlement = readFileSync(resolve(CONTROLLERS, "runtime", "runtime-entitlement.controller.ts"), "utf8");
    assert.ok(entitlement.includes("RuntimeReleaseGuard"), "fixture: the controller names the guard in a comment");
    assert.equal(appliedGuards(entitlement).has("RuntimeReleaseGuard"), false);
});

test("strip-comments: keeps strings that contain comment markers", () => {
    assert.equal(stripComments('const u = "https://x"; // gone'), 'const u = "https://x"; ');
    assert.equal(stripComments("a /* b */ c"), "a   c");
    assert.equal(stripComments("const t = `/* ${x} */`;"), "const t = `/* ${x} */`;");
    assert.equal(stripComments('f("a\\"b") // c', { blankStrings: true }), 'f("") ');
});

// An entitlement answer that cannot be read is not a closed gate: reading it
// as closed would skip the 403 checks on every release-gated route.
test("rbac-authorization: an unreadable entitlement answer fails instead of reading as closed", () => {
    assert.equal(runtimeOpenFrom(200, { enabled: true, released: true }), true);
    assert.equal(runtimeOpenFrom(200, { enabled: false, released: false }), false);
    assert.equal(runtimeOpenFrom(200, { data: { enabled: false } }), false);
    assert.throws(() => runtimeOpenFrom(500, { enabled: false }), /answered 500/);
    assert.throws(() => runtimeOpenFrom(404, undefined), /answered 404/);
    assert.throws(() => runtimeOpenFrom(200, {}), /enabled=undefined/);
    assert.throws(() => runtimeOpenFrom(200, { enabled: "false" }), /enabled="false"/);
});
