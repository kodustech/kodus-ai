import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { runtimeGates, type ManifestEntry } from "../../scenarios/rbac-authorization.js";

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
