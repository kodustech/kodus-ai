/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { suiteCatalogRequest } from "@services/runtime/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { ProofFlows } from "../environments/[environmentId]/_components/proof-flows";

jest.mock("@services/runtime/api", () => ({
    suiteCatalogRequest: jest.fn(async () => ({ items: [], total: 0 })),
}));

it("shows a quarantined test and requests its release", async () => {
    const request = suiteCatalogRequest as jest.Mock;
    let released = false;
    request.mockImplementation(async (_id, path, method) => {
        if (method === "POST" && path === "tests/quarantine") {
            released = true;
            return { state: "requested" };
        }
        if (path === "quarantine-policy")
            return {
                autoEntry: true,
                entryFlakyCount: 1,
                recoveryTarget: 3,
                version: 0,
            };
        if (path.startsWith("specs/events"))
            return {
                total: 1,
                items: [
                    {
                        eventKey: "manual:1",
                        title: "Check coupon history",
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
                        legacySpecQuarantine: true,
                        state: released ? "active" : "quarantined",
                        version: 4,
                        reason: "unstable",
                        greenStreak: 2,
                        lastStatus: "passed",
                        flows: [],
                        tests: [
                            {
                                title: "coupon",
                                state: released ? "active" : "quarantined",
                                signature: released ? null : "[pw:old] known",
                                policy: "automatic",
                                reason: "unstable",
                                version: 4,
                                greenStreak: 2,
                            },
                        ],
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

    const view = render(
        <QueryClientProvider client={new QueryClient()}>
            <ProofFlows id="env-1" manage />
        </QueryClientProvider>,
    );

    expect(
        await screen.findByRole("button", { name: /Empty Flow/ }),
    ).toBeInTheDocument();
    expect(await screen.findByText("1 tests quarantined")).toBeInTheDocument();
    expect(await screen.findByText("Legacy spec quarantine no longer applies. Enroll individual tests to suppress known failures.")).toBeInTheDocument();
    const entry = screen.getByRole("spinbutton", { name: "Distinct commits with a flaky failure before entry" });
    const recovery = screen.getByRole("spinbutton", { name: "Clean main runs before release" });
    for (const field of [entry, recovery]) {
        fireEvent.change(field, { target: { value: "" } });
        expect(field).toHaveValue(null);
        expect(field).toBeInvalid();
        fireEvent.submit(field.closest("form")!);
        expect(request.mock.calls.some(([, path, method]) => path === "quarantine-policy" && method === "PUT")).toBe(false);
        fireEvent.change(field, { target: { value: "2" } });
        expect(field).toBeValid();
    }
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    expect(await screen.findByText("Check coupon history")).toBeInTheDocument();
    expect(await screen.findByText("owner")).toBeInTheDocument();
    expect(await screen.findByText(/active → quarantined/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Manage tests" }));
    expect(screen.getByText("Older Playwright signature. Enroll the current failure again.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Release" }));
    await waitFor(() =>
        expect(request).toHaveBeenCalledWith(
            "env-1",
            "tests/quarantine",
            "POST",
            expect.objectContaining({
                spec: "checkout.spec.ts",
                title: "coupon",
                repositoryId: "repo",
                state: "active",
                expectedVersion: 4,
                requestId: expect.any(String),
                reason: "Manual release",
            }),
        ),
    );
    view.unmount();
    render(
        <QueryClientProvider client={new QueryClient()}>
            <ProofFlows id="env-1" manage />
        </QueryClientProvider>,
    );
    expect(await screen.findByText("0 tests quarantined")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Manage tests" }));
    expect(screen.queryByRole("button", { name: "Release" })).toBeNull();
});

it("requests repository discovery for the selected environment", async () => {
    const request = suiteCatalogRequest as jest.Mock;
    request.mockImplementation(async (_id, _path, method) =>
        _path === "quarantine-policy"
            ? {
                  autoEntry: true,
                  entryFlakyCount: 1,
                  recoveryTarget: 3,
                  version: 0,
              }
            : method === "POST"
              ? { discoveredSpecs: 2, discoveredFlows: 1 }
              : { items: [], total: 0 },
    );
    render(
        <QueryClientProvider client={new QueryClient()}>
            <ProofFlows id="env-sync" manage />
        </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Sync from repo" }));
    await waitFor(() =>
        expect(request).toHaveBeenCalledWith("env-sync", "flows/sync", "POST"),
    );
});

it("filters specs when clicking a flow pill", async () => {
    const request = suiteCatalogRequest as jest.Mock;
    request.mockImplementation(async (_id, path) => {
        if (path === "quarantine-policy")
            return {
                autoEntry: true,
                entryFlakyCount: 1,
                recoveryTarget: 3,
                version: 0,
            };
        if (path.startsWith("flows?")) {
            return {
                total: 2,
                items: [
                    {
                        flowId: "flow-cart",
                        version: 1,
                        name: "Cart",
                        description: "",
                        health: { totalSpecs: 1, quarantinedCount: 0 },
                        specs: [{ repositoryId: "repo", spec: "cart.spec.ts" }],
                    },
                    {
                        flowId: "flow-auth",
                        version: 1,
                        name: "Auth",
                        description: "",
                        health: { totalSpecs: 1, quarantinedCount: 1 },
                        specs: [{ repositoryId: "repo", spec: "auth.spec.ts" }],
                    },
                ],
            };
        }
        return {
            total: 2,
            items: [
                {
                    repositoryId: "repo",
                    spec: "cart.spec.ts",
                    state: "active",
                    version: 1,
                    greenStreak: 0,
                    flows: [{ flowId: "flow-cart", name: "Cart" }],
                },
                {
                    repositoryId: "repo",
                    spec: "auth.spec.ts",
                    state: "quarantined",
                    version: 1,
                    greenStreak: 0,
                    flows: [{ flowId: "flow-auth", name: "Auth" }],
                },
            ],
        };
    });

    render(
        <QueryClientProvider client={new QueryClient()}>
            <ProofFlows id="env-filter" manage />
        </QueryClientProvider>,
    );

    expect(await screen.findByText("cart.spec.ts")).toBeInTheDocument();
    expect(screen.getAllByText("Quarantine data unavailable")).toHaveLength(2);
    expect(screen.getByText("auth.spec.ts")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Cart/ }));
    expect(screen.getByText("cart.spec.ts")).toBeInTheDocument();
    expect(screen.queryByText("auth.spec.ts")).toBeNull();

    // Clicking the active flow pill clears the filter
    fireEvent.click(screen.getByRole("button", { name: /Cart/ }));
    expect(screen.getByText("auth.spec.ts")).toBeInTheDocument();
});
