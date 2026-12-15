/** @jest-environment jsdom */
import type { SecurityScan } from "@services/security-scans/types";
import { render, screen } from "@testing-library/react";

import { estimateCost, ScanCost } from "./scan-cost";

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
    expect(screen.getByText("Above limit of $2.00")).toBeTruthy();
});
it("distinguishes an unknown token rate from a free run and missing history", () => {
    const { rerender } = render(<ScanCost history={[scan(0)]} scope={scope} />);
    expect(screen.getByText("300 tokens")).toBeTruthy();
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
