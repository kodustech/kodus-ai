/** @jest-environment jsdom */
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@components/ui/tabs";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { getOrganizationMembers } from "src/features/ee/subscription/_services/billing/members";

import { AuthorFilters } from "./author-filters";

jest.mock("src/features/ee/subscription/_services/billing/members", () => ({
    getOrganizationMembers: jest.fn(),
    MEMBERS_UNAVAILABLE: { status: "unavailable", members: [] },
}));
jest.mock("./ignored-users-card", () => ({
    IgnoredUsersCard: ({
        connectionId,
        organizationMembers,
    }: {
        connectionId: string;
        organizationMembers: { name: string }[];
    }) => (
        <div>
            {connectionId}/{organizationMembers[0]?.name}
        </div>
    ),
}));

it("loads only the opened tab, at most three connections at once, and reuses the result", async () => {
    const fetchMembers = jest.mocked(getOrganizationMembers);
    let release!: () => void;
    const first = new Promise<void>((resolve) => {
        release = resolve;
    });
    fetchMembers.mockImplementation(async ({ connectionId }) => {
        if (connectionId === "1") await first;
        if (connectionId === "2") throw new Error("unavailable");
        return {
            status: "ok",
            complete: true,
            members: [{ id: 1, login: " user" + connectionId + " " }],
        };
    });
    const client = new QueryClient();
    render(
        <QueryClientProvider client={client}>
            <Tabs defaultValue="repos">
                <TabsList>
                    <TabsTrigger value="repos">Repositories</TabsTrigger>
                    <TabsTrigger value="filters">Filters</TabsTrigger>
                </TabsList>
                <TabsContent value="filters">
                    <AuthorFilters
                        teamId="t"
                        connections={["1", "2", "3", "4"].map(
                            (connectionId) => ({ connectionId }),
                        )}
                        config={undefined}
                    />
                </TabsContent>
            </Tabs>
        </QueryClientProvider>,
    );
    expect(fetchMembers).not.toHaveBeenCalled();
    const select = (name: string) =>
        fireEvent.mouseDown(screen.getByText(name), { button: 0 });
    select("Filters");
    expect(fetchMembers).toHaveBeenCalledTimes(3);
    release();
    await screen.findByText("4/user4");
    expect(screen.getByRole("alert").textContent).toBe(
        "Could not load PR authors.",
    );
    expect(screen.getByText("1/user1")).toBeTruthy();
    select("Repositories");
    select("Filters");
    await screen.findByText("3/user3");
    expect(fetchMembers).toHaveBeenCalledTimes(4);
    client.clear();
});

it("keeps filters available without requesting authors when Git is disconnected", () => {
    jest.mocked(getOrganizationMembers).mockClear();
    render(
        <QueryClientProvider client={new QueryClient()}>
            <AuthorFilters teamId="t" connections={[]} config={undefined} />
        </QueryClientProvider>,
    );
    expect(screen.getByText("/").textContent).toBe("/");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(getOrganizationMembers).not.toHaveBeenCalled();
});
