/** @jest-environment jsdom */
import { getSecurityScan } from "@services/security-scans/fetch";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";

import { RefutedFindings } from "./refuted-findings";

jest.mock("@services/security-scans/fetch", () => ({
    getSecurityScan: jest.fn(),
}));

const scan = (refuted: number) => ({ uuid: "s1", outcome: { refuted } }) as any;

const renderIt = (s: ReturnType<typeof scan>) =>
    render(
        <QueryClientProvider client={new QueryClient()}>
            <RefutedFindings scan={s} />
        </QueryClientProvider>,
    );

describe("RefutedFindings", () => {
    it("renders nothing when the check refuted nothing", () => {
        const { container } = renderIt(scan(0));
        expect(container.textContent).toBe("");
    });

    it("loads why each finding was set aside only when opened", async () => {
        jest.mocked(getSecurityScan).mockResolvedValueOnce({
            refutedFindings: [
                {
                    title: "Any user reads any order",
                    filePath: "src/orders.ts",
                    startLine: 12,
                    vulnerabilityClass: "authz",
                    rationale: "requireAdmin guards the route at app.ts:4",
                },
            ],
        } as any);
        const { container } = renderIt(scan(1));
        expect(screen.getByText(/Set aside on verification · 1/)).toBeTruthy();
        expect(getSecurityScan).not.toHaveBeenCalled();

        const details = container.querySelector("details")!;
        details.open = true;
        fireEvent(details, new Event("toggle"));

        expect(
            await screen.findByText(
                "requireAdmin guards the route at app.ts:4",
            ),
        ).toBeTruthy();
        expect(screen.getByText("src/orders.ts:12")).toBeTruthy();
    });

    it("says when each set-aside finding is worth reading again, and lists every one", async () => {
        jest.mocked(getSecurityScan).mockResolvedValueOnce({
            refutedFindings: [
                {
                    title: "Any user reads any order",
                    filePath: "src/orders.ts",
                    startLine: 12,
                    vulnerabilityClass: "authz",
                    rationale: "requireAdmin guards the route",
                },
                {
                    title: "Search builds raw SQL",
                    filePath: "src/search.ts",
                    startLine: 5,
                    vulnerabilityClass: "injection",
                    rationale: "the value is bound as a parameter",
                },
            ],
        } as any);
        const { container } = renderIt(scan(2));
        const details = container.querySelector("details")!;
        details.open = true;
        fireEvent(details, new Event("toggle"));

        expect(
            await screen.findByText("the value is bound as a parameter"),
        ).toBeTruthy();
        // Display only: both records stay listed.
        expect(container.querySelectorAll("li")).toHaveLength(2);
        expect(
            screen
                .getAllByTestId("refuted-reopen-when")
                .map((p) => p.textContent),
        ).toEqual([
            "Reopen when the code at src/orders.ts:12 changes, or when new evidence shows a caller reaches it without the access check the second check found.",
            "Reopen when the code at src/search.ts:5 changes, or when new evidence shows input a user controls reaches it without the escaping or validation the second check found.",
        ]);
    });
});

it("says it could not load the records, never that none was recorded", async () => {
    jest.mocked(getSecurityScan).mockRejectedValueOnce(new Error("offline"));
    const { container } = render(
        <QueryClientProvider
            client={
                new QueryClient({
                    defaultOptions: { queries: { retry: false } },
                })
            }>
            <RefutedFindings scan={scan(1)} />
        </QueryClientProvider>,
    );
    const details = container.querySelector("details")!;
    details.open = true;
    fireEvent(details, new Event("toggle"));
    expect(
        await screen.findByText(/Could not load what was set aside/),
    ).toBeTruthy();
    expect(screen.queryByText("Not recorded for this scan.")).toBeNull();
});
