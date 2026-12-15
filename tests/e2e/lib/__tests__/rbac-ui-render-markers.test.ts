import { strict as assert } from "node:assert";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { stripComments } from "../strip-comments.js";
import { RENDER_ROUTES } from "../../scenarios/rbac-ui-render.js";

const APP_DIR = resolve(
    import.meta.dirname,
    "..", "..", "..", "..",
    "apps", "web", "src", "app", "(app)",
);

/** Source of the route's own files, excluding nested dynamic segments. */
function routeSource(path: string): string {
    const dir = join(APP_DIR, ...path.replace(/^\//, "").split("/"));
    const out: string[] = [];
    const walk = (d: string) => {
        for (const name of readdirSync(d)) {
            const full = join(d, name);
            if (statSync(full).isDirectory()) {
                if (!name.startsWith("[")) walk(full);
            } else if (/\.tsx?$/.test(name)) {
                out.push(readFileSync(full, "utf8"));
            }
        }
    };
    walk(dir);
    return out.join("\n").toLowerCase();
}

// A renamed heading made /settings/git fail for every role, owner included,
// while the scenario was being skipped for an unrelated reason.
test("rbac-ui-render: each render marker still exists in its route's source", () => {
    for (const { path, marker } of RENDER_ROUTES) {
        if (!marker) continue;
        assert.ok(
            routeSource(path).includes(marker),
            `marker "${marker}" not found under apps/web/src/app/(app)${path}`,
        );
    }
});

// The playwright spec finds the Usage nav entry by its link target; the label
// changed from "Token usage" to "Usage" once and the spec, matching on the
// label, failed for every role allowed to see it. Comments are stripped so a
// commented-out line cannot satisfy the check.
test("rbac-ui-render: the sidebar still links the Usage entry to /token-usage", () => {
    const sidebar = stripComments(readFileSync(
        resolve(import.meta.dirname, "..", "..", "..", "..", "apps", "web", "src", "core", "layout", "sidebar", "index.tsx"),
        "utf8",
    ));
    assert.match(sidebar, /href:\s*"\/token-usage"/);
    const spec = stripComments(readFileSync(resolve(import.meta.dirname, "..", "..", "playwright", "rbac-ui-render.mjs"), "utf8"));
    const declared = [...spec.matchAll(/const USAGE_NAV_HREF = "([^"]*)";/g)].map((m) => m[1]);
    assert.deepEqual(declared, ["/token-usage"]);
    assert.ok(
        spec.includes("nav.locator(`a[href^=\"${USAGE_NAV_HREF}\"]`)"),
        "the nav locator must select the entry by USAGE_NAV_HREF",
    );
    assert.doesNotMatch(spec, /name:\s*\/Token usage\//);
});
