/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react";

import { IssueSecurityFacts } from "./issue-security-details";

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
