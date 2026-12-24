/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import type { PullRequestBusinessLogic } from "@services/business-logic/types";
import { render, screen } from "@testing-library/react";

import { BusinessLogicCard } from "./business-logic-card";

let result: PullRequestBusinessLogic | undefined;
jest.mock("@services/business-logic/hooks", () => ({
    usePullRequestBusinessLogic: () => ({ data: { result } }),
}));

const base = {
    checkedAt: new Date().toISOString(),
    checks: 1,
    tasks: [],
};

const renderWith = (value: PullRequestBusinessLogic) => {
    result = value;
    return render(<BusinessLogicCard repositoryId="repo-1" prNumber={12} />);
};

describe("BusinessLogicCard · a judge that ran out of time (#2747)", () => {
    it("names the model and the limit, not the generic couldn't-judge text", () => {
        renderWith({
            ...base,
            status: "not_checked",
            notChecked: "couldnt_judge",
            notCheckedReason: "judge_timeout",
            timeout: { model: "deepseek-v4.1-flash", seconds: 300 },
        });

        expect(
            screen.getByText(
                "deepseek-v4.1-flash, the Business Rules model, didn't answer within 300 seconds, so this PR wasn't checked against its task. The same model will likely run out of time again: pick a faster Business Rules model in Routing, then check again.",
            ),
        ).toBeInTheDocument();
        expect(
            screen.queryByText(/The model couldn't judge this PR/),
        ).not.toBeInTheDocument();
    });

    it("points to the repository or directory settings when they set the model", () => {
        renderWith({
            ...base,
            status: "not_checked",
            notChecked: "couldnt_judge",
            notCheckedReason: "judge_timeout",
            timeout: { model: "gpt-5.5", seconds: 300, overridden: true },
        });

        expect(
            screen.getByText(
                "gpt-5.5, the model this repository's (or directory's) code review settings use, didn't answer within 300 seconds, so this PR wasn't checked against its task. That model wins over Routing: pick a faster one in the repository's (or directory's) code review settings, then check again.",
            ),
        ).toBeInTheDocument();
    });

    it("still says it timed out for a run saved without the model", () => {
        renderWith({
            ...base,
            status: "not_checked",
            notChecked: "couldnt_judge",
            notCheckedReason: "judge_timeout",
        });

        expect(
            screen.getByText(
                "The Business Rules model didn't answer in time, so this PR wasn't checked against its task. If it happens again, pick a faster Business Rules model in Routing, then check again.",
            ),
        ).toBeInTheDocument();
    });
});

describe("BusinessLogicCard · a re-check that ran out of time", () => {
    it("says only the re-check didn't run, under the result that stands", () => {
        renderWith({
            ...base,
            status: "met",
            tasks: [],
            skippedSince: {
                checkedAt: new Date().toISOString(),
                notChecked: "couldnt_judge",
                notCheckedReason: "judge_timeout",
                timeout: { model: "deepseek-v4.1-flash", seconds: 300 },
            },
        });

        const note = screen.getByText(/so the result above still stands/);
        expect(note).toHaveTextContent(
            "deepseek-v4.1-flash, the Business Rules model, didn't answer within 300 seconds, so the re-check didn't run.",
        );
        expect(note).not.toHaveTextContent("wasn't checked against its task");
    });
});

describe("BusinessLogicCard · documents Kody did not read (#2724)", () => {
    const task = (unreadDocuments?: string[]) => ({
        tracker: "GitHub",
        id: "#81",
        unreadDocuments,
        requirements: [{ requirement: "AC1", state: "met" as const }],
        outOfScope: [],
    });

    it("says a passing check is partly read, not met, and names what was not read", () => {
        renderWith({
            ...base,
            status: "open",
            tasks: [task(["artifact #4 qa.md (over the 3-document limit)"])],
        });

        expect(screen.getByText("Passes, partly read")).toBeInTheDocument();
        expect(
            screen.getByText(
                "Coverage incomplete: not read, so not checked: artifact #4 qa.md (over the 3-document limit). Requirements in them may be missing from this PR.",
            ),
        ).toBeInTheDocument();
    });

    it("stays plain Met when every document was read", () => {
        renderWith({ ...base, status: "met", tasks: [task()] });

        expect(screen.getByText("Met")).toBeInTheDocument();
        expect(
            screen.queryByText(/Coverage incomplete/),
        ).not.toBeInTheDocument();
    });
});

describe("BusinessLogicCard · a task the model returned nothing for (#2747)", () => {
    const met = {
        tracker: "Linear",
        id: "KOD-1",
        requirements: [{ requirement: "AC1", state: "met" as const }],
        outOfScope: [],
    };

    it("says not every task was checked and names the one that timed out", () => {
        renderWith({
            ...base,
            status: "open",
            tasks: [met],
            notJudged: [
                {
                    tracker: "Linear",
                    id: "KOD-2",
                    timeout: { model: "gpt-5.5", seconds: 300 },
                },
            ],
        });

        expect(screen.getByText("Passes, not all checked")).toBeInTheDocument();
        expect(
            screen.getByText(
                "gpt-5.5, the Business Rules model, didn't answer within 300 seconds, so KOD-2 wasn't checked. The same model will likely run out of time again: pick a faster Business Rules model in Routing, then check again.",
            ),
        ).toBeInTheDocument();
    });

    it("names a task whose answer couldn't be used", () => {
        renderWith({
            ...base,
            status: "met",
            tasks: [met],
            notJudged: [{ tracker: "Linear", id: "KOD-2" }],
        });

        expect(
            screen.getByText(
                "KOD-2 wasn't checked: the model's answer couldn't be used. Check again.",
            ),
        ).toBeInTheDocument();
    });

    it("reads a task too thin to check as not all checked, naming what Kody didn't read (#2724)", () => {
        renderWith({
            ...base,
            status: "open",
            tasks: [met],
            thinTasks: [
                {
                    tracker: "GitHub",
                    id: "#81",
                    unreadDocuments: [
                        "artifact #4 qa.md (over the 3-document limit)",
                    ],
                },
            ],
        });

        expect(screen.getByText("Passes, not all checked")).toBeInTheDocument();
        expect(
            screen.getByText(
                "#81 wasn't checked: it has too little in it to check against. Add acceptance criteria, then check again. Kody didn't read artifact #4 qa.md (over the 3-document limit): if the criteria are there, move them into the task.",
            ),
        ).toBeInTheDocument();
    });
});

describe("BusinessLogicCard · a check that passes with something open (#2763)", () => {
    const task = (partOf?: boolean) => ({
        tracker: "GitHub",
        id: "#87",
        ...(partOf ? { partOf } : {}),
        requirements: [
            { requirement: "AC1", state: "met" as const },
            { requirement: "AC2", state: "partial" as const },
            { requirement: "AC3", state: "missing" as const },
        ],
        outOfScope: [],
    });

    it("says it passes with gaps open, not that there are gaps to fix", () => {
        renderWith({ ...base, status: "open", tasks: [task()] });

        expect(screen.getByText("Passes, not all met")).toBeInTheDocument();
        expect(screen.queryByText("Gaps to fix")).not.toBeInTheDocument();
        // Open by default, like a gap to fix: the partial row is shown.
        expect(screen.getByText("AC2")).toBeInTheDocument();
    });

    it("says a PR that is part of the task isn't asked to fix what's missing, as Kody's comment does", () => {
        renderWith({ ...base, status: "open", tasks: [task(true)] });

        expect(
            screen.getByText(
                "This PR says it is part of #87: what's missing is listed, but not as something to fix here.",
            ),
        ).toBeInTheDocument();
    });

    it("still says gaps to fix when the check fails", () => {
        renderWith({ ...base, status: "gaps", tasks: [task()] });

        expect(screen.getByText("Gaps to fix")).toBeInTheDocument();
    });
});
