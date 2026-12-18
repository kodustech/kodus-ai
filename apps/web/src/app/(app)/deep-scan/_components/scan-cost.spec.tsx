/** @jest-environment jsdom */
import type { SecurityScan } from "@services/security-scans/types";
import { fireEvent, render, screen } from "@testing-library/react";

import { estimateCost, fileEstimate, ScanCost } from "./scan-cost";

const scope: Parameters<typeof estimateCost>[1] = {
    teamId: "t",
    repositoryId: "r",
    analyses: ["code"],
    mode: "incremental",
    contextProfile: "",
    linked: false,
};
const scan = (usd: number) =>
    ({
        teamId: "t",
        repository: { id: "r" },
        status: "completed",
        modelName: "demo",
        spend: { inputTokens: 220, outputTokens: 80, usd, requests: 1 },
    }) as SecurityScan;
it("uses only the five latest matching completed scans", () => {
    const base = scan(99);
    const others: Partial<SecurityScan>[] = [
        { status: "stopped_by_budget" },
        { teamId: "other" },
        { mode: "full" },
        { modelId: "other" },
        { includeLinkedRepositories: true },
        { analyses: ["cloud"] },
        { modelName: "old" },
        { contextProfile: "other" },
    ];
    const history = [
        scan(1),
        ...others.map((o) => ({ ...base, ...o })),
        ...[2, 4, 8, 16, 32].map(scan),
    ];
    expect(estimateCost(history, scope)).toEqual({
        usd: 4,
        tokens: 300,
        count: 5,
    });
    render(
        <ScanCost
            history={history}
            scope={scope}
            cap={{ unit: "usd", value: 2 }}
        />,
    );
    expect(screen.getByText("$4.00")).toBeTruthy();
    expect(
        screen.getByText("Above limit of $2.00").closest("details"),
    ).toBeNull();
    const summary = screen.getByText("Estimate details");
    const details = summary.closest("details");
    expect(details?.open).toBe(false);
    expect(details?.textContent).toContain("300 tokens");
    fireEvent.click(summary);
    expect(details?.open).toBe(true);
});
it("distinguishes an unknown token rate from a free run and missing history", () => {
    const { rerender } = render(<ScanCost history={[scan(0)]} scope={scope} />);
    expect(screen.getByText("300 tokens")).toBeTruthy();
    expect(screen.queryByText("No spend limit")).toBeNull();
    expect(screen.getByText(/USD price unavailable/)).toBeTruthy();
    rerender(<ScanCost history={[]} scope={scope} />);
    expect(screen.getByText("Estimate unavailable")).toBeTruthy();
    expect(screen.queryByText(/\$0/)).toBeNull();
});

it("quotes the first run and adds one inventory request across sections", () => {
    const quote = {
        full: { tokens: 9000, usd: 0.45, files: 3, unknownSizes: 0 },
        incremental: { tokens: 3000, usd: 0.15, files: 1, unknownSizes: 1 },
        inventory: { tokens: 2000, usd: 0.1 },
    };
    const { rerender } = render(
        <ScanCost
            history={[]}
            quote={quote}
            scope={{ ...scope, analyses: ["code", "supply", "cloud"] }}
        />,
    );
    expect(screen.getByText("$0.25")).toBeTruthy();
    expect(
        screen.getByText(/1 file · Inventory review · Some sizes assumed/),
    ).toBeTruthy();
    rerender(
        <ScanCost
            history={[scan(99)]}
            quote={quote}
            scope={{ ...scope, mode: "full" }}
        />,
    );
    expect(screen.getByText("$0.45")).toBeTruthy();
    expect(screen.getByText(/3 files/)).toBeTruthy();
});

it("adds the inventory range once and warns when only the high scenario exceeds the limit", () => {
    const quote = {
        inventory: {
            tokens: 1000,
            usd: 0.15,
            low: { tokens: 500, usd: 0.1 },
            high: { tokens: 2000, usd: 0.2 },
        },
        full: {
            tokens: 4000,
            usd: 1,
            files: 1,
            unknownSizes: 0,
            low: { tokens: 2000, usd: 0.5 },
            high: { tokens: 6000, usd: 2 },
        },
    };
    const { rerender } = render(
        <ScanCost
            history={[]}
            quote={quote}
            scope={{
                ...scope,
                mode: "full",
                analyses: ["code", "supply", "infrastructure"],
            }}
            cap={{ unit: "usd", value: 2 }}
        />,
    );
    expect(screen.getByText("$1.15")).toBeTruthy();
    expect(screen.getByText("$0.60–$2.20")).toBeTruthy();
    expect(screen.getByText("May exceed limit of $2.00")).toBeTruthy();
    rerender(
        <ScanCost
            history={[]}
            quote={{
                inventory: {
                    tokens: 1000,
                    low: { tokens: 500 },
                    high: { tokens: 2000 },
                },
            }}
            scope={{ ...scope, analyses: ["supply"] }}
            cap={{ unit: "tokens", value: 1500 }}
        />,
    );
    expect(screen.getByText("500–2K tokens")).toBeTruthy();
    expect(screen.getByText("May exceed limit of 1.5K tokens")).toBeTruthy();
});

it("charges one extra report only for nonblank instructions", () => {
    const quote = {
        inventory: { tokens: 100, usd: 1 },
        instructions: { tokens: 30, usd: 2 },
    };
    const inventory = {
        ...scope,
        analyses: ["supply", "cloud"] as SecurityScan["analyses"] & string[],
    };
    expect(
        fileEstimate(quote, { ...inventory, customInstructions: " " })?.tokens,
    ).toBe(100);
    expect(
        fileEstimate(quote, {
            ...inventory,
            customInstructions: "Focus on storage",
        }),
    ).toMatchObject({ tokens: 130, usd: 3 });
    expect(
        estimateCost([scan(1)], {
            ...scope,
            customInstructions: "Focus on storage",
        }),
    ).toBeUndefined();
});

it("uses the policy count once even with report focus", () => {
    const quote = {
        inventory: { tokens: 100 },
        instructions: { tokens: 50 },
        policyReviews: [{ tokens: 80 }, { tokens: 120 }],
    };
    expect(
        fileEstimate(quote, {
            ...scope,
            analyses: ["supply"],
            businessPolicies: ["A", "B"],
            customInstructions: "Summarize",
        })?.tokens,
    ).toBe(220);
});

it("adds the cloud ranking request when the cloud analysis is chosen", () => {
    const quote = {
        full: { tokens: 9000, usd: 0.45, files: 3, unknownSizes: 0 },
        incremental: { tokens: 3000, usd: 0.15, files: 1, unknownSizes: 0 },
        inventory: { tokens: 2000, usd: 0.1 },
        cloudTriage: { tokens: 4000, usd: 0.2 },
    };
    const { rerender } = render(
        <ScanCost
            history={[]}
            quote={quote}
            scope={{ ...scope, analyses: ["supply", "cloud"] }}
        />,
    );
    expect(screen.getByText("$0.30")).toBeTruthy();
    expect(screen.getByText(/Inventory review · Cloud ranking/)).toBeTruthy();
    rerender(
        <ScanCost
            history={[]}
            quote={quote}
            scope={{ ...scope, analyses: ["supply"] }}
        />,
    );
    expect(screen.getByText("$0.10")).toBeTruthy();
});
