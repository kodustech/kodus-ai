/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react";

import {
    IssueSecurityEvidence,
    IssueSecurityFacts,
} from "./issue-security-details";

jest.mock("@components/ui/syntax-highlight", () => ({
    SyntaxHighlight: () => null,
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
                                { file: "a.go", line: 1, note: "exact", located: "exact" },
                                { file: "b.go", line: 2, note: "near", located: "near" },
                                { file: "c.go", line: 3, note: "gone", located: "unlocated" },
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
