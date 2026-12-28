/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { getOrganizationMembers } from "src/features/ee/subscription/_services/billing/members";

import { AuthorFilters } from "./author-filters";

jest.mock("src/features/ee/subscription/_services/billing/members", () => ({
    getOrganizationMembers: jest.fn(),
}));
jest.mock("next/navigation", () => ({
    useRouter: () => ({ refresh: jest.fn() }),
}));
jest.mock("@services/permissions/hooks", () => ({ usePermission: () => true }));
jest.mock("@services/organizationParameters/fetch", () => ({
    updateAuthorFilters: jest.fn(),
}));
jest.mock("@components/ui/toaster/use-toast", () => ({ toast: jest.fn() }));

it("keeps filters available without requesting authors when Git is disconnected", () => {
    render(
        <QueryClientProvider client={new QueryClient()}>
            <AuthorFilters teamId="t" connections={[]} config={undefined} />
        </QueryClientProvider>,
    );
    expect(screen.getByText("Excluded authors (none)")).toBeVisible();
    fireEvent.click(screen.getByText("Only these PR authors"));
    expect(screen.getByText("Included authors (none)")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(getOrganizationMembers).not.toHaveBeenCalled();
});
