import {
    partlyTestedRun,
    partlyTestedView,
    regressionRun,
    regressionView,
} from "./__fixtures__/run-detail";
import { UNREACHABLE_ONLY_TITLE } from "../labels";
import { coverageRows, untestedReason } from "./coverage";
import { plainText } from "./rich-text";
import { buildRunPaths } from "./run-paths";

const rowsOf = (
    run: ReturnType<typeof regressionRun>,
    steps = regressionView().steps,
) => coverageRows(buildRunPaths(run, steps), run);

describe("coverageRows", () => {
    it("explains a recorded pre-existing-only cause without claiming no request ran", () => {
        const reason = untestedReason(
            { entryPoint: "GET /cart", reason: "pre_existing" },
            "env-1",
        );
        expect(plainText(reason.detail)).toContain(
            "The same failure was observed on both versions",
        );
        expect(plainText(reason.detail)).not.toContain("No check reached");
    });

    it("labels every path plainly, regressions first", () => {
        const rows = rowsOf(regressionRun());
        expect(rows.map((r) => [r.entryPoint, r.label])).toEqual([
            ["POST /orders", "Regression"],
            ["GET /orders/:id", "Changed, as the PR intends"],
            ["GET /cart", "Same on both versions"],
            ["POST /payments", "Not tested"],
        ]);
        expect(plainText(rows[2].detail)).toBe("200 on main · 200 on this PR");
        expect(plainText(rows[1].detail)).toBe(
            "Differs in json.total_before_tax",
        );
    });

    it("a member the recipe does not boot says so, and how to boot it", () => {
        const { detail, action } = untestedReason(
            {
                entryPoint: "POST /invoices/preview",
                reason: "blocker",
                blocker: { kind: "other_repo", alias: "billing" },
            },
            "env-1",
        );
        expect(plainText(detail)).toBe(
            "The setup file does not boot billing. Add it to services.needs in .kodus/workspace.yaml on the default branch.",
        );
        expect(action).toEqual({
            href: "/runtime/environments/env-1",
            label: "Open the environment",
        });
    });

    it("a probe that could not sign in links to where a test account is added", () => {
        const { detail, action } = untestedReason(
            {
                entryPoint: "POST /billing/events/user-status-changed",
                reason: "inconclusive",
                inconclusiveCause: "not_authenticated",
            },
            "env-1",
        );
        expect(plainText(detail)).toContain("Add a Header / Token test account under Test Accounts & Auth");
        expect(action).toEqual({
            href: "/runtime/environments/env-1",
            label: "Add a test account",
        });
    });

    it("a probe whose test account was sent and refused points at that account, not at adding one", () => {
        const { detail, action } = untestedReason(
            {
                entryPoint: "POST /billing/events/user-status-changed",
                reason: "inconclusive",
                inconclusiveCause: "not_authenticated",
                refusedRole: "admin",
            },
            "env-1",
        );
        expect(plainText(detail)).toContain("Kody sent the admin test account");
        expect(plainText(detail)).not.toContain("Add a Header / Token");
        expect(action).toEqual({
            href: "/runtime/environments/env-1",
            label: "Check the test account",
        });
    });

    it("names the missing variable and links to where it is added", () => {
        const payments = rowsOf(regressionRun()).at(-1)!;
        expect(plainText(payments.detail)).toBe(
            "Needs STRIPE_TEST_KEY, which this environment does not have.",
        );
        expect(payments.action).toEqual({
            href: "/runtime/environments/env-1",
            label: "Add STRIPE_TEST_KEY",
        });
        expect(payments.path).toBeUndefined();
    });

    it("a path that failed the same way on main reads as the same, not as 'already on main'", () => {
        const run = partlyTestedRun({
            probes: [
                { ...partlyTestedRun().probes![0], verdict: "pre_existing" },
            ],
        });
        const [row] = coverageRows(
            buildRunPaths(run, partlyTestedView().steps),
            run,
        );
        expect(row.label).toBe("Same on both versions, not as expected");
        expect(row.mark).toBe("same");
        expect(plainText(row.detail)).toContain("fails the same way on main");
    });

    it("without the report's reasons, an untested entry point says no probe reached it", () => {
        const run = partlyTestedRun();
        const rows = coverageRows(
            buildRunPaths(run, partlyTestedView().steps),
            run,
        );
        expect(rows.at(-1)).toMatchObject({
            entryPoint: "pkg/main.go",
            label: "Not tested",
        });
        expect(plainText(rows.at(-1)!.detail)).toBe("No check reached it.");
    });

    it("a Review as code Run stored without the planner's cause says no request reaches its files, as its headline does", () => {
        const uncovered = [{ entryPoint: "pkg/main.go", reason: "no_probe" as const, noProbeCause: "planner_declined" as const }];
        const reviewAsCode = partlyTestedRun({
            uncovered,
            check: { conclusion: "neutral", title: UNREACHABLE_ONLY_TITLE },
        });
        const rowOf = (run: ReturnType<typeof partlyTestedRun>) =>
            plainText(coverageRows(buildRunPaths(run, partlyTestedView().steps), run).at(-1)!.detail);
        expect(rowOf(reviewAsCode)).toBe("No test for this file: Kody judged that no request can reach it.");
        // Any other partly tested Run keeps the line of a report with no cause.
        expect(rowOf(partlyTestedRun({ uncovered }))).toBe("No test for this file: Kody could not test it.");
    });

    it("an undecided probe says why by its verdict", () => {
        const run = partlyTestedRun({
            probes: [
                { ...partlyTestedRun().probes![0], verdict: "inconclusive" },
            ],
        });
        const [row] = coverageRows(buildRunPaths(run, []), run);
        expect(row.mark).toBe("untested");
        expect(plainText(row.detail)).toMatch(/could not get a comparison that holds on main and this PR/);
    });

    it("another blocker kind links to the environment", () => {
        expect(
            untestedReason(
                {
                    entryPoint: "x",
                    reason: "blocker",
                    blocker: { kind: "external_service" },
                },
                "env 1",
            ),
        ).toEqual({
            detail: ["Blocked: external service."],
            action: {
                href: "/runtime/environments/env%201",
                label: "Open the environment",
            },
        });
    });
});

describe("report facts in plain words", () => {
    it("says why the planner left an entry point without a probe", () => {
        const reason = untestedReason(
            { entryPoint: "pkg/main.go", reason: "no_probe", noProbeCause: "explored_no_probe" },
            "env-1",
        );
        expect(plainText(reason.detail)).toBe(
            "No test for this file: Kody explored the app but found no request that reaches it.",
        );
    });

    it("says why the planner declined a file by its closed cause, and points a login to the environment", () => {
        const say = (declinedCause?: any) =>
            untestedReason({ entryPoint: "pkg/main.go", reason: "no_probe", noProbeCause: "planner_declined", ...(declinedCause ? { declinedCause } : {}) }, "env-1");
        expect(plainText(say("no_request_reaches").detail)).toBe("No test for this file: Kody judged that no request can reach it.");
        expect(plainText(say("could_not_trace").detail)).toBe("No test for this file: Kody could not find the request that reaches it.");
        expect(plainText(say("port_not_target").detail)).toBe(
            "No test for this file: Kody judged it is served on a port the environment's recipe does not expose. Check which port serves it and that it is listed under services.expose in the recipe, then run again.",
        );
        expect(plainText(say("job_only").detail)).toBe(
            "No test for this file: only a queue, a scheduled job, an LLM call or a webhook no service of the environment serves reaches it, so no probe can reach it from outside. Check it by hand, or through the request that enqueues it.",
        );
        expect(plainText(say("other").detail)).toBe("No test for this file: Kody could not test it.");
        expect(plainText(say().detail)).toBe("No test for this file: Kody could not test it.");
        const login = say("needs_login");
        expect(plainText(login.detail)).toBe(
            "No test for this file: the request that reaches it needs a login and Kody had no Header / Token test account it could use for it. Add or check one under Test Accounts & Auth on the environment page (email and password accounts sign in Flows, not probes).",
        );
        expect(login.action?.href).toContain("env-1");
    });

    it("says the probe could not authenticate without claiming both versions refused it", () => {
        const text = plainText(untestedReason({ entryPoint: "POST /things", reason: "inconclusive", inconclusiveCause: "not_authenticated" }, "env-1").detail);
        expect(text).toContain("could not authenticate");
        expect(text).not.toMatch(/both/);
    });

    it("says why a browser probe could not play and what to do, from the category the cell named", () => {
        const reason = untestedReason(
            {
                entryPoint: "GET /orders",
                reason: "inconclusive",
                inconclusiveCause: "browser_not_played",
                browserRefusal: "foreign_host",
            },
            "env-1",
        );
        const text = plainText(reason.detail);
        expect(text).toContain(
            "The page called a service that is not part of this environment",
        );
        expect(text).toContain("Add that service to the recipe");
        expect(text).not.toContain("answered differently between attempts");
        expect(reason.action).toEqual({
            href: "/runtime/environments/env-1",
            label: "Open the environment",
        });
    });

    it("says the booted app does not serve a route both versions answered 404, and links to the environment", () => {
        const reason = untestedReason(
            { entryPoint: "GET /products", reason: "inconclusive", inconclusiveCause: "route_not_served" },
            "env-1",
        );
        const text = plainText(reason.detail);
        expect(text).toContain("the app Kody booted does not serve it");
        expect(text).toContain("set the environment up again");
        expect(text).not.toContain("answered differently between attempts");
        expect(reason.action).toEqual({ href: "/runtime/environments/env-1", label: "Open the environment" });
    });

    it("does not claim the base varied for an inconclusive check with no named cause", () => {
        const text = plainText(untestedReason({ entryPoint: "GET /a", reason: "inconclusive" }, "env-1").detail);
        expect(text).not.toContain("answered differently between attempts");
    });

    it("says what the worker could not prepare when the probe was never sent, and links to the environment", () => {
        const why =
            "login password (E2E_PASSWORD of web) is shorter than 8 characters: too short to mask in an answer without damaging it";
        const reason = untestedReason(
            {
                entryPoint: "GET /profile",
                reason: "inconclusive",
                inconclusiveCause: "probe_not_sent",
                probeNotSent: why,
            },
            "env-1",
        );
        const text = plainText(reason.detail);
        expect(text).toBe(`Not tested: Kody could not prepare the probe, so it never sent it: ${why}`);
        expect(text).not.toContain("answered differently between attempts");
        expect(reason.action).toEqual({
            href: "/runtime/environments/env-1",
            label: "Open the environment",
        });
    });

    it("says which service and port to expose, with the exact recipe line, and links to the environment", () => {
        const { detail, action } = untestedReason(
            {
                entryPoint: "unmapped:src/views/Card.vue",
                reason: "no_probe",
                noProbeCause: "target_not_exposed",
                unreachableTarget: { service: "cypress", port: 8080 },
            },
            "env-1",
        );
        expect(plainText(detail)).toBe(
            "Kody needs service cypress port 8080 exposed; add - { service: cypress, port: 8080, kind: http } to services.expose of the recipe.",
        );
        expect(action).toEqual({
            href: "/runtime/environments/env-1",
            label: "Expose cypress:8080",
        });
    });

    it("falls back to a plain line when the cause carries no checked service and port", () => {
        const reason = untestedReason(
            { entryPoint: "pkg/main.go", reason: "no_probe", noProbeCause: "target_not_exposed" },
            "env-1",
        );
        expect(plainText(reason.detail)).toBe(
            "No test for this file: the service that serves it is not exposed in the recipe.",
        );
    });

    it("names the service the environment does not boot, and links to the environment", () => {
        const { detail, action } = untestedReason(
            { entryPoint: "unmapped:apps/web/x.tsx", reason: "no_probe", noProbeCause: "service_not_booted", notBootedService: "web" },
            "env-1",
        );
        expect(plainText(detail)).toBe(
            "This file belongs to the web service, which this environment does not boot. Turn it on in the setup file (the compose profile that switches it off) to test it.",
        );
        expect(action).toEqual({ href: "/runtime/environments/env-1", label: "Open the environment" });
    });

    it("keeps the generic line for a no_probe with no recorded cause", () => {
        const reason = untestedReason({ entryPoint: "pkg/main.go", reason: "no_probe" }, "env-1");
        expect(plainText(reason.detail)).toBe("No check reached it.");
    });

    it("says a first try set aside as cold was ignored, on the side it happened", () => {
        const run = regressionRun();
        run.probes = run.probes?.map((p, i) => (i === 0 ? { ...p, coldStart: [{ side: "pr" as const, round: 1 }] } : p));
        const rows = rowsOf(run);
        const cold = rows.filter((r) => plainText(r.detail).includes("hit a cold app"));
        expect(cold).toHaveLength(1);
        expect(plainText(cold[0].detail)).toContain("The first try after the reset hit a cold app on this PR and was ignored.");
    });
});

describe("a test account the machines could not receive", () => {
    const row = (uncovered: any, undeliveredAccounts?: string[]) => {
        const run = partlyTestedRun({ uncovered: [uncovered], uncoveredEntryPoints: [uncovered.entryPoint], undeliveredAccounts } as any);
        return rowsOf(run, []).find((r) => r.entryPoint === uncovered.entryPoint)!;
    };
    it.each([
        { inconclusiveCause: "not_authenticated", reason: "inconclusive" },
        { reason: "no_probe", noProbeCause: "planner_declined", declinedCause: "needs_login" },
        { reason: "inconclusive", inconclusiveCause: "probe_not_sent", probeNotSent: 'the test account "admin" could not reach the test machines' },
    ])("is not asked for again (%j)", (cause) => {
        const entry = { entryPoint: "POST /api/admin/users", ...cause };
        const held = row(entry, ["admin"]);
        expect(plainText(held.detail)).toContain("Nothing in the pull request causes it");
        expect(held.action).toBeUndefined();
        expect(plainText(row(entry).detail)).not.toContain("Nothing in the pull request causes it");
    });
    it("does not hide an account that was sent and refused", () => {
        const refused = { entryPoint: "GET /a", reason: "inconclusive", inconclusiveCause: "not_authenticated", refusedRole: "viewer" };
        expect(row(refused, ["admin"]).action?.label).toBe("Check the test account");
    });
});
