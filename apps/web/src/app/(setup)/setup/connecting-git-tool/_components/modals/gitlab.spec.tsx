/** @jest-environment jsdom */
import { createCodeManagementIntegration } from "@services/codeManagement/fetch";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { GitlabTokenModal } from "./gitlab";

globalThis.ResizeObserver ??= class {
    observe = jest.fn();
    unobserve = jest.fn();
    disconnect = jest.fn();
};

jest.mock("@services/codeManagement/fetch", () => ({
    createCodeManagementIntegration: jest.fn(),
}));
jest.mock("@components/ui/magic-modal", () => ({
    magicModal: { lock: jest.fn(), unlock: jest.fn(), hide: jest.fn() },
    useMagicModalState: () => ({ closeable: true }),
}));
jest.mock("@components/ui/kody-review-preview", () => ({
    KodyReviewPreview: () => null,
}));
jest.mock("src/core/components/system/git-token-docs", () => ({
    GitTokenDocs: () => null,
}));

const renderModal = () =>
    render(
        <GitlabTokenModal
            teamId="team-1"
            userId="user-1"
            userEmail="user@example.test"
        />,
    );

const openSelfHosted = () =>
    fireEvent.click(screen.getByRole("button", { name: /Self-hosted/ }));

const urlInput = () =>
    screen.getByPlaceholderText("Enter the URL of your authentication server");

it("does not change the self-hosted URL input from uncontrolled to controlled", () => {
    const consoleError = jest
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
    renderModal();

    openSelfHosted();
    fireEvent.change(urlInput(), {
        target: { value: "https://gitlab.example.test" },
    });

    const logged = consoleError.mock.calls
        .map((args) => args.map(String).join(" "))
        .join("\n");
    expect(logged).not.toContain(
        "changing an uncontrolled input to be controlled",
    );
    consoleError.mockRestore();
});

it("submits the self-hosted URL typed in the input", async () => {
    const create = jest
        .mocked(createCodeManagementIntegration)
        .mockReset()
        .mockResolvedValue({
            data: { success: true, status: "SUCCESS" },
            statusCode: 201,
        });
    renderModal();

    openSelfHosted();
    fireEvent.change(screen.getByPlaceholderText("Paste your Token here"), {
        target: { value: "glpat-token" },
    });
    fireEvent.change(urlInput(), {
        target: { value: "https://gitlab.example.test" },
    });

    const save = screen.getByRole<HTMLButtonElement>("button", {
        name: "Validate and save",
    });
    await waitFor(() => expect(save.disabled).toBe(false));
    fireEvent.click(save);

    await waitFor(() =>
        expect(create).toHaveBeenCalledWith({
            integrationType: "GITLAB",
            authMode: "token",
            token: "glpat-token",
            host: "https://gitlab.example.test",
            organizationAndTeamData: { teamId: "team-1" },
        }),
    );
});
