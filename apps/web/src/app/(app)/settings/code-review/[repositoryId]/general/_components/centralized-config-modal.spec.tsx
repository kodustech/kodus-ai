/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { useGetSelectedRepositories } from "@services/codeManagement/hooks";
import { render, screen } from "@testing-library/react";

import { CentralizedConfigModal } from "./centralized-config-modal";

jest.mock("next/navigation", () => ({ useRouter: () => ({}) }));
jest.mock("@hooks/use-invalidate-queries", () => ({
    useReactQueryInvalidateQueries: () => ({}),
}));
jest.mock("@services/codeManagement/hooks", () => ({
    useGetSelectedRepositories: jest.fn(() => ({ isLoading: true })),
}));
jest.mock("@services/parameters/fetch", () => ({}));

it("reads repositories only while the configuration dialog is open", () => {
    const modal = (open: boolean) => (
        <CentralizedConfigModal
            teamId="team"
            open={open}
            onOpenChange={jest.fn()}
            onSaved={jest.fn()}
            centralizedConfig={{
                enabled: true,
                repository: { id: "1", name: "api" },
            }}
        />
    );
    const { rerender } = render(modal(false));
    expect(useGetSelectedRepositories).toHaveBeenLastCalledWith("team", false);
    rerender(modal(true));
    expect(useGetSelectedRepositories).toHaveBeenLastCalledWith("team", true);
    expect(screen.getByText("Loading repositories…")).toBeInTheDocument();
    rerender(modal(false));
    expect(useGetSelectedRepositories).toHaveBeenLastCalledWith("team", false);
});
