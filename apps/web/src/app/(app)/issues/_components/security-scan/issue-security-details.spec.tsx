/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react";

import {
    IssueSecurityEvidence,
    IssueSecurityFacts,
} from "./issue-security-details";

jest.mock("@components/ui/syntax-highlight", () => ({
    SyntaxHighlight: () => null,
}));
const reopenAction = jest.fn();
jest.mock("../status-select", () => ({
    useIssueStatusChange: () => [reopenAction, { loading: false }],
}));
jest.mock("@services/permissions/hooks", () => ({
    usePermission: () => true,
}));
it("distinguishes possible fixes from verified merge history", () => {
    const pr = { number: 7, url: "https://github.com/acme/repo/pull/7" };
    const { rerender } = render(
        <IssueSecurityFacts issue={{ security: { candidateFixes: [pr] } }} />,
    );
    expect(
        screen
            .getByRole("link", { name: /Possible fix · PR #7/ })
            .getAttribute("href"),
    ).toBe(pr.url);
    rerender(
        <IssueSecurityFacts
            issue={{
                security: {
                    verifiedFixes: [
                        { ...pr, sha: "abc123456", at: "2026-01-01" },
                    ],
                },
            }}
        />,
    );
    expect(screen.queryByText(/Possible fix/)).toBeNull();
    expect(
        screen
            .getByRole("link", { name: /Fix verified in PR #7 · abc1234/ })
            .getAttribute("href"),
    ).toBe(pr.url);
});

describe("reader check", () => {
    const fileLink = {
        label: "apps/api/auth.controller.ts",
        url: "https://github.com/acme/repo/blob/abc/apps/api/auth.controller.ts",
    };
    const check = {
        status: "breaks-reader" as const,
        readers: [
            {
                file: "apps/web/page.tsx",
                line: 17,
                kind: "production" as const,
                clientRead: true as const,
            },
            { file: "tests/a.spec.ts", line: 3, kind: "test" as const },
        ],
        totalReaders: 2,
        searchedLiterals: ["sso_handoff"],
        checked: "source-only" as const,
        commitSha: "abc",
    };
    const renderCheck = (readerCheck: typeof check | object) =>
        render(
            <IssueSecurityEvidence
                issue={{
                    language: "typescript",
                    fileLink,
                    security: {
                        evidence: {
                            attackPath: [],
                            readerCheck: readerCheck as never,
                        },
                    },
                }}
            />,
        );

    it("shows the touched reader and the larger option, and the source-only label once opened", () => {
        renderCheck(check);
        expect(screen.getByText(/Touches:/).textContent).toContain(
            "apps/web/page.tsx:17",
        );
        expect(
            screen.getByText(/The smallest fix in the text below would break/)
                .textContent,
        ).toContain("apps/api/auth.controller.ts, apps/web/page.tsx");
        fireEvent.click(
            screen.getByRole("button", {
                name: /Readers and callers checked \(2\)/,
            }),
        );
        expect(
            screen.getByText(
                "Checked by reading the source only. Nothing was run or tested.",
            ),
        ).toBeTruthy();
        expect(
            screen
                .getByRole("link", { name: "apps/web/page.tsx:17" })
                .getAttribute("href"),
        ).toBe("https://github.com/acme/repo/blob/abc/apps/web/page.tsx#L17");
        expect(screen.queryByText(/pull request|Create PR|patch/i)).toBeNull();
    });

    it("says none were found by literal search, never safe", () => {
        renderCheck({
            ...check,
            status: "clear",
            judged: "http-only",
            readers: [],
            totalReaders: 0,
        });
        fireEvent.click(
            screen.getByRole("button", {
                name: /Readers and callers checked \(0\)/,
            }),
        );
        expect(
            screen.getByText("No readers found by literal search."),
        ).toBeTruthy();
        expect(screen.queryByText(/safe/i)).toBeNull();
        expect(screen.queryByText(/Touches:/)).toBeNull();
    });

    it("lists readers no rule judged as places to open, not as checked", () => {
        renderCheck({
            ...check,
            status: "unchecked",
            readers: [
                {
                    file: "apps/web/src/app/(auth)/sso-callback/page.tsx",
                    line: 4,
                    kind: "production",
                },
            ],
            totalReaders: 1,
        });
        expect(screen.getByTestId("readers-unchecked").textContent).toContain(
            "cannot tell whether the fix breaks it",
        );
        expect(screen.queryByText(/Readers and callers checked/)).toBeNull();
        expect(screen.queryByText(/Touches:/)).toBeNull();
        fireEvent.click(
            screen.getByRole("button", {
                name: /Other code that uses this, not checked \(1\)/,
            }),
        );
        expect(
            screen.getByText("apps/web/src/app/(auth)/sso-callback/page.tsx:4"),
        ).toBeTruthy();
    });

    it("shows an older clear that names no judging rule as not checked", () => {
        renderCheck({ ...check, status: "clear" });
        expect(screen.getByTestId("readers-unchecked")).toBeTruthy();
        expect(screen.queryByText(/Readers and callers checked/)).toBeNull();
    });

    it("says nothing was searched, never that nothing reads it", () => {
        renderCheck({
            ...check,
            status: "unchecked",
            readers: [],
            totalReaders: 0,
            searchedLiterals: [],
        });
        expect(screen.getByTestId("readers-unchecked").textContent).toContain(
            "found no name in the code to search for",
        );
        expect(screen.queryByText(/No readers found/)).toBeNull();
        expect(screen.queryByText(/Searched for/)).toBeNull();
    });

    it("hides what a stale check found", () => {
        renderCheck({
            ...check,
            status: "stale",
            readers: [],
            totalReaders: 0,
        });
        expect(screen.getByText(/result is hidden/)).toBeTruthy();
        expect(screen.queryByText(/Touches:/)).toBeNull();
        expect(screen.queryByText("apps/web/page.tsx:17")).toBeNull();
    });
});

describe("attack path steps", () => {
    it("marks an approximate line only on unlocated steps", () => {
        render(
            <IssueSecurityEvidence
                issue={{
                    language: "go",
                    fileLink: { label: "a.go", url: "https://x.test/a.go" },
                    security: {
                        evidence: {
                            attackPath: [
                                {
                                    file: "a.go",
                                    line: 1,
                                    note: "exact",
                                    located: "exact",
                                },
                                {
                                    file: "b.go",
                                    line: 2,
                                    note: "near",
                                    located: "near",
                                },
                                {
                                    file: "c.go",
                                    line: 3,
                                    note: "gone",
                                    located: "unlocated",
                                },
                                { file: "d.go", line: 4, note: "old scan" },
                            ],
                        },
                    },
                }}
            />,
        );
        expect(screen.getAllByText("(approximate line)")).toHaveLength(1);
        expect(screen.getByText("c.go:3").nextSibling?.textContent).toBe(
            "(approximate line)",
        );
        expect(screen.getByText("b.go:2").getAttribute("title")).toMatch(
            /same function/,
        );
        expect(screen.getByText("a.go:1").getAttribute("title")).toBeNull();
    });
});

describe("fix check", () => {
    const pr = { number: 7, url: "https://github.com/acme/repo/pull/7" };
    const check = {
        ...pr,
        sha: "abcdef123456",
        at: "2026-12-01T10:00:00.000Z",
        model: "model-x",
    };
    const place = (over: object) => ({
        file: "a.ts",
        line: 3,
        verdict: "confirmed" as const,
        role: "primary" as const,
        ...over,
    });
    const show = (
        fixChecks: object[],
        extra: Partial<
            Parameters<typeof IssueSecurityEvidence>[0]["issue"]
        > = {},
    ) =>
        render(
            <IssueSecurityEvidence
                issueId="u1"
                issue={{
                    language: "typescript",
                    status: "resolved",
                    repository: { id: "r", name: "r" },
                    security: { fixChecks: fixChecks as never },
                    ...extra,
                }}
            />,
        );

    it("shows the confirmed check with its quoted line and Reopen calling the status change", () => {
        show([
            {
                ...check,
                verdict: "confirmed",
                places: [place({ quote: "return safe();" })],
            },
        ]);
        expect(screen.getByText("Fix check")).toBeTruthy();
        expect(
            screen.getByText("Confirmed: PR #7 changes a.ts:3."),
        ).toBeTruthy();
        expect(screen.getByText("Quoted line: return safe();")).toBeTruthy();
        expect(
            screen.getByText("Checked by model-x on 2026-12-01."),
        ).toBeTruthy();
        expect(screen.getByText(/A fix is confirmed per place/)).toBeTruthy();
        expect(
            screen.getByText(/Reopen this issue if this closure is wrong/),
        ).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Reopen" }));
        expect(reopenAction).toHaveBeenCalledWith("open");
    });

    it("says each reason in the specified words", () => {
        const other = place({
            file: "b.ts",
            line: 9,
            verdict: "untouched",
            role: "occurrence",
        });
        const { unmount } = show(
            [
                {
                    ...check,
                    verdict: "not_confirmed",
                    code: "also-at",
                    reason: "also at 1 place",
                    places: [place({}), other],
                    readers: {
                        untouched: 2,
                        sample: [{ file: "r.ts", line: 4 }],
                    },
                },
            ],
            { status: "open" },
        );
        expect(screen.getByText("Not confirmed: also at 1 place")).toBeTruthy();
        expect(
            screen.getByText(
                "1 other places of this issue were not changed by PR #7: b.ts:9.",
            ),
        ).toBeTruthy();
        expect(
            screen.getByText(
                "2 places read what this fix changes and were not in the PR: r.ts:4. Found by literal search, not by a test.",
            ),
        ).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Reopen" })).toBeNull();
        unmount();

        const copy: Array<[object, string]> = [
            [
                {
                    code: "sink-untouched",
                    places: [place({ verdict: "untouched" })],
                },
                "PR #7 does not change the code at a.ts:3, where the finding ends.",
            ],
            [
                {
                    code: "too-large",
                    places: [
                        place({ verdict: "not_confirmed", code: "too-large" }),
                    ],
                },
                "a.ts is larger than 400 KB. Check this place by hand, then reopen or close the issue.",
            ],
            [
                {
                    code: "quote-not-in-change",
                    places: [place({ verdict: "not_confirmed" })],
                },
                "Not confirmed: the quoted line is not in the change",
            ],
            [
                {
                    verdict: "not_checked",
                    code: "credential-file",
                    places: [
                        place({
                            verdict: "not_checked",
                            code: "credential-file",
                        }),
                    ],
                },
                "Not checked: a.ts is a credential file. It is not sent to the model.",
            ],
            [
                {
                    code: "read-failed",
                    places: [
                        place({
                            verdict: "not_confirmed",
                            code: "read-failed",
                        }),
                    ],
                },
                "Could not read a.ts at abcdef1.",
            ],
        ];
        for (const [over, text] of copy) {
            const view = show(
                [{ ...check, verdict: "not_confirmed", ...over }],
                {
                    status: "open",
                },
            );
            expect(screen.getByText(text)).toBeTruthy();
            view.unmount();
        }
    });

    it("says an old closure had no evidence stored", () => {
        show([], {
            security: {
                verifiedFixes: [{ ...pr, sha: "abc123456", at: "2026-01-01" }],
            },
        });
        expect(
            screen.getByText("Closed before the evidence was stored."),
        ).toBeTruthy();
        expect(screen.getByRole("button", { name: "Reopen" })).toBeTruthy();
    });
});

describe("what a finding needs on line one", () => {
    const path = [
        { file: "src/a.ts", line: 3, note: "POST /claims reaches the handler" },
        { file: "src/b.ts", line: 9, note: "the id goes to the query" },
    ];
    const show = (evidence: object, owner?: object) =>
        render(
            <IssueSecurityEvidence
                issue={{
                    language: "typescript",
                    ...(owner ? { owner: owner as never } : {}),
                    security: {
                        evidence: {
                            attackPath: path,
                            verified: true,
                            ...evidence,
                        },
                    },
                }}
            />,
        );

    it("puts the foothold first, then the files touched and the owner", () => {
        const { container } = show(
            { foothold: "code already running inside a claim" },
            { gitId: "x", username: "billing", origin: "codeowners" },
        );
        expect(screen.getByTestId("finding-needs").textContent).toBe(
            "Needs: code already running inside a claim",
        );
        expect(container.textContent).toContain("Touches 2 files");
        expect(container.textContent).toContain("Owner: @billing");
        expect(
            container.firstElementChild!.firstElementChild!.contains(
                screen.getByTestId("finding-needs"),
            ),
        ).toBe(true);
    });

    it("falls back to the assumption, then to the entry point, never a placeholder", () => {
        const { unmount } = show({ assumption: "port 9000 is public" });
        expect(screen.getByTestId("finding-needs").textContent).toBe(
            "Needs: port 9000 is public",
        );
        unmount();
        show({});
        expect(screen.getByTestId("finding-needs").textContent).toBe(
            "Entry: POST /claims reaches the handler (src/a.ts:3)",
        );
    });

    it("shows no line when the evidence names nothing", () => {
        render(
            <IssueSecurityEvidence
                issue={{
                    language: "typescript",
                    security: { evidence: { attackPath: [], verified: true } },
                }}
            />,
        );
        expect(screen.queryByTestId("finding-needs")).toBeNull();
        expect(document.body.textContent).not.toMatch(/Needs:|Entry:|unknown/i);
    });
});

describe("a finding whose evidence is missing", () => {
    it("shows where its attack path runs, never what the report claims", () => {
        render(
            <IssueSecurityEvidence
                issue={{
                    language: "typescript",
                    security: {
                        evidence: {
                            verified: false,
                            foothold: "a signed-in user",
                            attackPath: [
                                {
                                    file: "src/a.ts",
                                    line: 3,
                                    note: "the id goes to the query unchecked",
                                },
                            ],
                        },
                    },
                }}
            />,
        );
        expect(document.body.textContent).toContain("src/a.ts:3");
        expect(document.body.textContent).not.toMatch(
            /unchecked|signed-in user/,
        );
        expect(screen.queryByTestId("finding-needs")).toBeNull();
    });
});

describe("what kind of finding it is", () => {
    it("says what can happen first, with the technical names after it", () => {
        const { container } = render(
            <IssueSecurityFacts
                issue={{
                    security: {
                        vulnerabilityClass: "ssrf",
                        cwe: "CWE-918",
                        evidence: { verified: true, attackPath: [] },
                    },
                }}
            />,
        );
        expect(container.textContent).toContain(
            "The server may be made to call addresses it should not reach · SSRF · CWE-918",
        );
    });

    it("says no 'may happen' sentence for a finding no check confirmed", () => {
        const { container } = render(
            <IssueSecurityFacts
                issue={{
                    security: {
                        vulnerabilityClass: "ssrf",
                        cwe: "CWE-918",
                        evidence: { verified: false, attackPath: [] },
                    },
                }}
            />,
        );
        expect(container.textContent).not.toMatch(/\bmay\b/);
        expect(container.textContent).toContain("SSRF · CWE-918");
    });
});
