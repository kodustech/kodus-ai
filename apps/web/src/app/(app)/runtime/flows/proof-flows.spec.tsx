/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { suiteCatalogRequest } from "@services/runtime/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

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

it("requests repository discovery for the selected environment", async () => {
    const request = suiteCatalogRequest as jest.Mock;
    request.mockImplementation(async (_id, _path, method) =>
        method === "POST"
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

it("finds specs beyond the first page and offers a custom path", async () => {
    const request = suiteCatalogRequest as jest.Mock;
    global.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
    };
    HTMLElement.prototype.scrollIntoView = jest.fn();
    const member = { repositoryId: "repo", spec: "mapped.spec.ts" };
    const flow = {
        flowId: "flow",
        version: 1,
        name: "Cart",
        description: "",
        health: { totalSpecs: 1, quarantinedCount: 0 },
        specs: [member],
    };
    const tracked = (spec: string) => ({
        ...member,
        spec,
        state: "active",
        flows: [],
        version: 0,
        greenStreak: 0,
    });
    request.mockImplementation(async (_id, path) => {
        if (path.startsWith("flows?")) return { items: [flow], total: 1 };
        const offset = new URLSearchParams(path.split("?")[1]).get("offset");
        return {
            items: [tracked(offset === "0" ? member.spec : "later.spec.ts")],
            total: 2,
        };
    });
    render(
        <QueryClientProvider client={new QueryClient()}>
            <ProofFlows
                id="picker"
                manage
                repos={[{ repositoryId: "repo", label: "Repo" }]}
            />
        </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Manage" }));
    const picker = screen.getByRole("combobox", { name: "Spec path" });
    fireEvent.click(picker);
    const option = await screen.findByRole("option", { name: "later.spec.ts" });
    expect(screen.queryByRole("option", { name: member.spec })).toBeNull();
    fireEvent.click(option);
    expect(picker).toHaveTextContent("later.spec.ts");
    fireEvent.click(picker);
    fireEvent.change(screen.getByPlaceholderText("Search specs"), {
        target: { value: "manual.py" },
    });
    fireEvent.click(
        await screen.findByRole("option", { name: "Map 'manual.py'" }),
    );
    expect(picker).toHaveTextContent("manual.py");
});
