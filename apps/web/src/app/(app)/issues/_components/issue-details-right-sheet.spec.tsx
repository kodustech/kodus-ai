/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react";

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
    CopyFixPromptButton: () => null,
}));
jest.mock("./status-select", () => ({ StatusSelect: () => null }));
jest.mock("./severity-level-select", () => ({
    SeverityLevelSelect: () => null,
}));
jest.mock("../../deep-scan/_components/decision-history", () => ({
    DecisionHistory: () => null,
}));
jest.mock("./security-scan/issue-security-details", () => ({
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
        expect(screen.getByText("Open question")).toBeTruthy();
        expect(document.body.textContent).not.toMatch(
            /Signing key committed|signing key is in the repository|Rotate/,
        );
    });

    it("shows the check-first step, not one that cannot be undone, when it holds under an assumption", () => {
        mockIssue = issue({
            verified: true,
            assumption: "The key signs production tokens.",
        });
        render(<IssueDetailsRightSheet issues={[]} />);

        expect(screen.getByTestId("sheet-title").textContent).toBe(
            "Signing key committed",
        );
        expect(screen.getByText("Holds if")).toBeTruthy();
        expect(document.body.textContent).toContain(
            "Check first that this holds: The key signs production tokens.",
        );
        expect(document.body.textContent).not.toMatch(/Rotate the signing key/);
    });

    it("keeps the fix of a proven finding as written", () => {
        mockIssue = issue({ verified: true });
        render(<IssueDetailsRightSheet issues={[]} />);

        expect(screen.getByText("Proven")).toBeTruthy();
        expect(document.body.textContent).toContain(
            "Rotate the signing key and delete it from the history.",
        );
    });
});
