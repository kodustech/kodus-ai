/** @jest-environment jsdom */
import { fireEvent, render, screen, within } from "@testing-library/react";

import { IssueDetailsRightSheet } from "./issue-details-right-sheet";

let mockIssue: unknown;
jest.mock("@services/issues/hooks", () => ({
    useIssue: () => ({
        data: mockIssue,
        isFetching: false,
        refetch: jest.fn(),
    }),
}));
jest.mock("nuqs", () => ({ useQueryState: () => ["i1", jest.fn()] }));
jest.mock("@tanstack/react-query", () => ({
    useQueryClient: () => ({ cancelQueries: jest.fn() }),
}));
jest.mock("@hooks/use-shortcut", () => ({ useShortcut: () => {} }));
jest.mock("@components/ui/markdown", () => ({
    Markdown: ({ children }: { children: React.ReactNode }) => (
        <div>{children}</div>
    ),
}));
jest.mock("@components/ui/sheet", () => {
    const Pass = ({ children }: { children?: React.ReactNode }) => (
        <div>{children}</div>
    );
    return {
        Sheet: Pass,
        SheetClose: Pass,
        SheetContent: Pass,
        SheetDescription: Pass,
        SheetFooter: Pass,
        SheetHeader: Pass,
        SheetTitle: ({ children }: { children?: React.ReactNode }) => (
            <h2 data-testid="sheet-title">{children}</h2>
        ),
    };
});
jest.mock("@components/ui/scroll-area", () => ({
    ScrollArea: ({ children }: { children?: React.ReactNode }) => (
        <div>{children}</div>
    ),
}));
jest.mock("@components/ui/tooltip", () => {
    const Pass = ({ children }: { children?: React.ReactNode }) => (
        <>{children}</>
    );
    return { Tooltip: Pass, TooltipContent: () => null, TooltipTrigger: Pass };
});
jest.mock("./copy-fix-prompt-button", () => ({
    CopyFixPromptButton: ({ variant }: { variant?: string }) => (
        <button type="button" data-variant={variant}>
            Copy fix prompt
        </button>
    ),
}));
jest.mock("./status-select", () => ({ StatusSelect: () => null }));
jest.mock("./finding-feedback", () => ({
    FindingFeedback: () => <span data-testid="feedback" />,
}));
jest.mock("./severity-level-select", () => ({
    SeverityLevelSelect: () => null,
}));
jest.mock("../../deep-scan/_components/decision-history", () => ({
    DecisionHistory: () => null,
}));
jest.mock("./security-scan/issue-security-details", () => ({
    IssueFixLinks: () => null,
    IssueSecurityEvidence: () => null,
    IssueSecurityFacts: () => null,
}));

const destructive =
    "The signing key is in the repository.\n\n**Fix**\nRotate the signing key and delete it from the history.\n\nCWE-798 · found at 0123456789ab";

const issue = (evidence: object) => ({
    title: "Signing key committed",
    description: destructive,
    age: "1 day",
    label: "security",
    severity: "high",
    status: "open",
    source: "security_scan",
    fileLink: { label: "src/keys.ts", url: "https://example.test/k" },
    prLinks: [],
    repositoryLink: { label: "shop", url: "https://example.test" },
    reactions: { thumbsUp: 0, thumbsDown: 0 },
    gitOrganizationName: "acme",
    language: "typescript",
    repository: { id: "r1", name: "shop" },
    security: {
        vulnerabilityClass: "secret_identity",
        startLine: 7,
        evidence: { attackPath: [], ...evidence },
    },
});

describe("IssueDetailsRightSheet readiness of a deep scan finding", () => {
    it("shows a finding with no evidence as its open question only", () => {
        mockIssue = issue({ verified: false });
        render(<IssueDetailsRightSheet issues={[]} />);

        expect(screen.getByTestId("sheet-title").textContent).toBe(
            "Open question: at src/keys.ts:7, can a credential or an identity be used by someone else (secret or identity)? The independent check could not judge it.",
        );
        expect(screen.getByTestId("feedback")).toBeTruthy();
        expect(screen.queryByText("What can happen")).toBeNull();
        expect(screen.queryByText("How to fix")).toBeNull();
        expect(document.body.textContent).not.toMatch(
            /Signing key committed|signing key is in the repository|Rotate/,
        );
    });

    it("says what it depends on as a statement, and no fix that cannot be undone, when it holds under an assumption", () => {
        mockIssue = issue({
            verified: true,
            assumption: "The key signs production tokens.",
        });
        render(<IssueDetailsRightSheet issues={[]} />);

        expect(screen.getByTestId("sheet-title").textContent).toBe(
            "Signing key committed",
        );
        expect(document.body.textContent).toContain(
            "Only if this is true: The key signs production tokens. The scan can’t see that from the code.",
        );
        expect(document.body.textContent).toContain(
            "Check first that this holds: The key signs production tokens.",
        );
        expect(document.body.textContent).not.toMatch(/Rotate the signing key/);
    });

    it("shows the scan's short sentences, with the full text one click away", () => {
        mockIssue = issue({
            verified: true,
            assumption: "The key signs production tokens.",
            summary: {
                impact: "Anyone who can read the repository can sign in as any user.",
                condition: "Only if this key is set in production.",
                fix: "Read the key from the environment in keys.ts.",
            },
        });
        render(<IssueDetailsRightSheet issues={[]} />);

        expect(screen.getByTestId("finding-impact").textContent).toBe(
            "Anyone who can read the repository can sign in as any user.",
        );
        const happens = screen.getByTestId("finding-impact").parentElement!;
        expect(happens.textContent).toContain(
            "Only if this key is set in production. The scan can’t see that from the code.",
        );
        // Nothing to answer: feedback is the thumbs, at the top.
        expect(document.body.textContent).not.toMatch(/Check first|dismiss/i);
        expect(happens.textContent).not.toContain("signs production tokens");
        fireEvent.click(within(happens).getByText("Show all"));
        expect(happens.textContent).toContain("signs production tokens");
        expect(document.body.textContent).toContain(
            "Read the key from the environment in keys.ts.",
        );
    });

    it("never shows a short fix that cannot be undone before the finding is proven", () => {
        mockIssue = issue({
            verified: true,
            assumption: "The key signs production tokens.",
            summary: { fix: "Rotate the signing key." },
        });
        render(<IssueDetailsRightSheet issues={[]} />);
        expect(document.body.textContent).not.toMatch(/Rotate/);
        expect(document.body.textContent).toContain("Check first that this");
    });

    it("shows nothing of the summary for a blocked finding", () => {
        mockIssue = issue({
            verified: false,
            summary: { impact: "Anyone can sign in.", fix: "Change keys.ts." },
        });
        render(<IssueDetailsRightSheet issues={[]} />);
        expect(document.body.textContent).not.toMatch(
            /Anyone can sign in|Change keys/,
        );
    });

    it("keeps the fix of a proven finding as written", () => {
        mockIssue = issue({ verified: true });
        render(<IssueDetailsRightSheet issues={[]} />);

        expect(screen.queryByText(/Check first/)).toBeNull();
        expect(document.body.textContent).toContain(
            "Rotate the signing key and delete it from the history.",
        );
    });

    it("opens with what can happen in one sentence; the whole report stays closed", () => {
        mockIssue = {
            ...issue({ verified: true }),
            description:
                "Entry: src/keys.ts:7. Attacker: anyone with the repository.\nImpact: anyone with a clone can sign in as any user. It never expires.\nFix: move it.\n\n**Fix**\nMove the key to the secret store.\n\nCWE-798 · found at 0123456789ab",
        };
        render(<IssueDetailsRightSheet issues={[]} />);

        expect(screen.getByTestId("finding-impact").textContent).toBe(
            "Anyone with a clone can sign in as any user.",
        );
        expect(
            screen.getByText("Move the key to the secret store."),
        ).toBeTruthy();
        const report = screen.getByText(/It never expires/).closest("details")!;
        expect(report.open).toBe(false);
        // One primary action.
        expect(
            document.querySelectorAll('[data-variant="primary"]'),
        ).toHaveLength(1);
    });

    it("says what kind of harm it is when the report has no impact sentence", () => {
        mockIssue = issue({ verified: true });
        render(<IssueDetailsRightSheet issues={[]} />);
        expect(
            screen.getByTestId("finding-impact").textContent!.length,
        ).toBeGreaterThan(10);
    });
});
