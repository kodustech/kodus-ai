/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { suiteCatalogRequest } from "@services/runtime/api";
import { ProofFlows } from "../environments/[environmentId]/_components/proof-flows";

jest.mock("@services/runtime/api", () => ({
    suiteCatalogRequest: jest.fn(async () => ({ items: [], total: 0 })),
}));

it("shows an unmapped quarantined spec and requests an audited release", async () => {
    const request = suiteCatalogRequest as jest.Mock;
    request.mockImplementation(async (_id, path, method) => {
        if (method === "POST") return { state: "requested" };
        if (path.startsWith("specs/events"))
            return {
                total: 1,
                items: [
                    {
                        eventKey: "manual:1",
                        actor: "owner",
                        fromState: "active",
                        toState: "quarantined",
                        reason: "unstable",
                        createdAt: "2026-12-04T00:00:00Z",
                    },
                ],
            };
        if (path.startsWith("specs?"))
            return {
                total: 1,
                items: [
                    {
                        repositoryId: "repo",
                        spec: "checkout.spec.ts",
                        state: "quarantined",
                        version: 4,
                        reason: "unstable",
                        greenStreak: 2,
                        lastStatus: "passed",
                        flows: [],
                    },
                ],
            };
        return {
            total: 1,
            items: [
                {
                    flowId: "flow",
                    name: "Empty Flow",
                    description: "",
                    health: { totalSpecs: 0, quarantinedCount: 0 },
                    specs: [],
                },
            ],
        };
    });

    render(
        <QueryClientProvider client={new QueryClient()}>
            <ProofFlows id="env-1" manage />
        </QueryClientProvider>,
    );

    expect(
        await screen.findByText("Empty Flow", { selector: "strong" }),
    ).toBeInTheDocument();
    expect(await screen.findByText("2 / 3 on main")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    expect(await screen.findByText("owner")).toBeInTheDocument();
    expect(await screen.findByText(/active → quarantined/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Release" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Reason" }), {
        target: { value: "Verified on main" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() =>
        expect(request).toHaveBeenCalledWith(
            "env-1",
            "specs/quarantine",
            "POST",
            expect.objectContaining({
                spec: "checkout.spec.ts",
                repositoryId: "repo",
                state: "active",
                expectedVersion: 4,
                requestId: expect.any(String),
                reason: "Verified on main",
            }),
        ),
    );
});
