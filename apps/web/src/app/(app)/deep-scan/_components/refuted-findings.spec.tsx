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
});
