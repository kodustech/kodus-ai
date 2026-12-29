import { pullRequestRunView } from "@libs/runtime/api/domain/pull-request-runs";
import { checkConclusionFor } from "@libs/runtime/run/run-state";
import { TO_CONFIRM_LABEL } from "@libs/runtime/run/tested-entry-points";

import type { ProbeVerdict, RuntimeRun, RuntimeRunSummary } from "../contracts";
import {
    REVIEW_AS_CODE_LABEL,
    runOutcomeTone,
    UNREACHABLE_ONLY_TITLE,
    verdictChipLabel,
} from "../labels";
import { partlyTestedRun } from "./__fixtures__/run-detail";
import { runVerdictWords, type PrRunView } from "./pull-request-runs";
import { runDiagnosisOf } from "./run-diagnosis";
import { runListRow } from "./run-list";
import { buildRunPaths } from "./run-paths";

// The pull requests list and the Run page name a finished Run's verdict with
// the same words: the list reads the API's PR view, the page reads the Run's
// paths, and both go through verdictChipLabel.

const probe = (patch: Partial<ProbeVerdict>): ProbeVerdict =>
    ({
        probeId: "p1",
        entryPoint: "GET /api/health",
        verdict: "inconclusive",
        reason: "r",
        ...patch,
    }) as ProbeVerdict;

const detailLabel = (run: RuntimeRun) =>
    verdictChipLabel(run.state, buildRunPaths(run, []).testedCount);

const listLabel = (run: RuntimeRun) =>
    runVerdictWords(
        pullRequestRunView({
            ...run,
            environmentId: "env",
        } as Parameters<typeof pullRequestRunView>[0]) as unknown as PrRunView,
    ).label;

describe("verdict label parity between the PR list and the Run page", () => {
    const cases: Array<[string, RuntimeRun, string]> = [
        [
            "every probe inconclusive",
            partlyTestedRun({
                state: "partly_tested",
                probes: [
                    probe({ probeId: "a" }),
                    probe({ probeId: "b", entryPoint: "POST /orders" }),
                ],
            }),
            "Nothing tested",
        ],
        [
            "only a probe outside the PR's paths decided",
            partlyTestedRun({
                state: "partly_tested",
                probes: [
                    probe({
                        entryPoint: "unmapped",
                        exercised: "GET /other",
                        verdict: "not_reproduced",
                    }),
                ],
            }),
            "Nothing tested",
        ],
        [
            "no probe at all",
            partlyTestedRun({ state: "partly_tested", probes: [] }),
            "Nothing tested",
        ],
        [
            "one path compared",
            partlyTestedRun({
                state: "partly_tested",
                probes: [
                    probe({ verdict: "not_reproduced" }),
                    probe({ probeId: "b", entryPoint: "POST /orders" }),
                ],
            }),
            "Partly tested",
        ],
        ["the detail fixture", partlyTestedRun(), "Partly tested"],
    ];

    it.each(cases)("%s", (_name, run, expected) => {
        expect(detailLabel(run)).toBe(expected);
        expect(listLabel(run)).toBe(expected);
    });
});

// A partly tested Run whose only untested changes no request reaches: its check
// is neutral and asks for a code review, and every view says so, in the same
// words and the same neutral tone.
describe("an unreachable-only Run reads 'Review as code' everywhere", () => {
    const check = checkConclusionFor("partly_tested", {
        verdictState: "partly_tested",
        findings: [],
        intendedFindings: [],
        forcedNeutral: [],
        unreachableOnly: true,
    });
    const run = partlyTestedRun({
        state: "partly_tested",
        probes: [probe({ probeId: "a" })],
        check,
    });
    const tested = buildRunPaths(run, []).testedCount;

    it("the check is neutral and titled for a code review", () => {
        expect(check.conclusion).toBe("neutral");
        expect(check.title.startsWith(UNREACHABLE_ONLY_TITLE)).toBe(true);
    });

    it("the PR list, the Runs list, the Run page and the diagnosis card agree", () => {
        const prList = runVerdictWords(
            pullRequestRunView({
                ...run,
                environmentId: "env",
            } as Parameters<typeof pullRequestRunView>[0]) as unknown as PrRunView,
        );
        const runsList = runListRow({ ...run, tested } as RuntimeRunSummary)
            .verdict;
        const runPage = {
            label: verdictChipLabel(run.state, tested, run.check),
            tone: runOutcomeTone(run),
        };
        const expected = { label: REVIEW_AS_CODE_LABEL, tone: "neutral" };
        expect({ prList, runsList, runPage }).toEqual({
            prList: expected,
            runsList: expected,
            runPage: expected,
        });
        expect(runDiagnosisOf(run, tested)?.verdict).toBe(REVIEW_AS_CODE_LABEL);
    });
});

// A partly tested Run that tested everything and only waits for a person to
// confirm what changed: no view calls it "Partly tested", and it keeps the
// tone of something that waits.
describe("a Run with only intended changes reads 'Changes to confirm' everywhere", () => {
    const changed = probe({ verdict: "finding", intent: "intended" });
    const check = checkConclusionFor("partly_tested", {
        verdictState: "partly_tested",
        findings: [],
        intendedFindings: [changed as never],
        forcedNeutral: [],
        intendedOnly: true,
    });
    const run = partlyTestedRun({
        state: "partly_tested",
        probes: [changed],
        check,
    });

    it("the check waits for a person and says what is left", () => {
        expect(check).toEqual({
            conclusion: "action_required",
            title: "Tested · 1 change to confirm",
        });
    });

    it("the PR list, the Runs list, the Run page and the diagnosis card agree", () => {
        const tested = buildRunPaths(run, []).testedCount;
        const expected = { label: TO_CONFIRM_LABEL, tone: "alert" };
        expect(
            runVerdictWords(
                pullRequestRunView({
                    ...run,
                    environmentId: "env",
                } as Parameters<
                    typeof pullRequestRunView
                >[0]) as unknown as PrRunView,
            ),
        ).toMatchObject(expected);
        expect(
            runListRow({ ...run, tested } as RuntimeRunSummary),
        ).toMatchObject({
            verdict: expected,
            detail: "Tested · 1 change to confirm",
        });
        expect({
            label: verdictChipLabel(run.state, tested, run.check),
            tone: runOutcomeTone(run),
        }).toEqual(expected);
        expect(runDiagnosisOf(run, tested)?.verdict).toBe(TO_CONFIRM_LABEL);
    });
});
