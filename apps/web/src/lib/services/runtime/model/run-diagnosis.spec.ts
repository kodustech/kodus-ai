import type { RuntimeRun } from "../contracts";
import { partlyTestedRun } from "./__fixtures__/run-detail";
import { runDiagnosisOf } from "./run-diagnosis";

const run = (over: Partial<RuntimeRun>): RuntimeRun => ({
    ...partlyTestedRun(),
    ...over,
});

describe("runDiagnosisOf", () => {
    it("has none while the Run is under way", () => {
        expect(runDiagnosisOf(run({ state: "testing" }))).toBeUndefined();
    });

    it("names the egress proxy when the PR boot was denied hosts, as the check does", () => {
        const d = runDiagnosisOf(
            run({
                state: "partly_tested",
                bootFailure: {
                    side: "pr",
                    kind: "external_service",
                    signature: "external_service:egress",
                    title: "The machine was denied registry.npmjs.org",
                    logTail: [],
                    at: "2026-01-01T00:05:00.000Z",
                    deniedHosts: ["registry.npmjs.org"],
                },
            }),
            0,
        );
        expect(d?.cause).toBe("pr_egress_denied");
        expect(d?.fix).toContain("Approve those hosts");
    });

    it("tells a timed out Run it waited for capacity", () => {
        const d = runDiagnosisOf(
            run({
                state: "timed_out",
                timeoutCause: "capacity",
                capacityWaitMs: 1_800_000,
            }),
        );
        expect(d?.cause).toBe("capacity_timeout");
        expect(d?.phases.queueMs).toBe(1_800_000);
    });

    it("names a partly tested Run with no path tested as the chip above it does", () => {
        expect(runDiagnosisOf(run({ state: "partly_tested" }), 0)?.verdict).toBe(
            "Nothing tested",
        );
        expect(runDiagnosisOf(run({ state: "partly_tested" }), 1)?.verdict).toBe(
            "Partly tested",
        );
    });

    it("names the cache import error behind a slow build", () => {
        const d = runDiagnosisOf(
            run({
                state: "no_regressions",
                buildCache: [
                    { side: "pr", imported: "error", exported: "landed" },
                ],
            }),
        );
        expect(d?.notes.map((n) => n.code)).toContain("cache_import_error");
    });
});
