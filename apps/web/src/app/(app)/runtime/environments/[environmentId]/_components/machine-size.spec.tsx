/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { toast } from "@components/ui/toaster/use-toast";
import { useUpdateEnvironmentSettings } from "@services/runtime/queries";
import { act, fireEvent, render, screen } from "@testing-library/react";

import { MachineSizeSetting } from "./machine-size";

jest.mock("@services/runtime/queries", () => ({
    useUpdateEnvironmentSettings: jest.fn(),
}));
jest.mock("@components/ui/toaster/use-toast", () => ({ toast: jest.fn() }));

// Radix's radio group measures its items.
beforeAll(() => {
    global.ResizeObserver = class {
        observe = jest.fn();
        unobserve = jest.fn();
        disconnect = jest.fn();
    };
});

const mutate = jest.fn();
beforeEach(() => {
    mutate.mockReset();
    (toast as jest.Mock).mockReset();
    (useUpdateEnvironmentSettings as jest.Mock).mockReturnValue({
        mutate,
        isPending: false,
    });
});

describe("MachineSizeSetting", () => {
    it("starts on Small by default on Kodus Cloud and hides Host default", () => {
        render(
            <MachineSizeSetting
                environmentId="env-1"
                setting={null}
                hasSetup
                canEdit
            />,
        );
        expect(
            screen.queryByRole("radio", { name: /Host default/ }),
        ).not.toBeInTheDocument();
        expect(
            screen.getByRole("radio", { name: /Small.*4 GB · 2 CPUs/ }),
        ).toBeChecked();
        expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
        expect(screen.queryByText(/Set it up again/)).not.toBeInTheDocument();
    });

    it("selects the saved preset before the first setup", () => {
        render(
            <MachineSizeSetting
                environmentId="env-1"
                setting="medium"
                hasSetup={false}
                canEdit
            />,
        );
        expect(
            screen.getByRole("radio", { name: /Medium.*8 GB · 4 CPUs/ }),
        ).toBeChecked();
    });

    it("shows the presets with their memory and CPUs", () => {
        render(
            <MachineSizeSetting
                environmentId="env-1"
                hasSetup={false}
                canEdit
            />,
        );
        expect(
            screen.getByRole("radio", { name: /Small.*4 GB · 2 CPUs/ }),
        ).toBeInTheDocument();
        expect(
            screen.getByRole("radio", { name: /Medium.*8 GB · 4 CPUs/ }),
        ).toBeInTheDocument();
        expect(
            screen.getByRole("radio", { name: /Large.*16 GB · 8 CPUs/ }),
        ).toBeInTheDocument();
        expect(
            screen.queryByText(/limits of your host/),
        ).not.toBeInTheDocument();
    });

    it("names the cell's own ceiling on a cell in the org's cloud", () => {
        render(
            <MachineSizeSetting
                environmentId="env-1"
                hasSetup={false}
                canEdit
                selfHosted
            />,
        );
        expect(screen.getByText(/limits of your host/)).toBeInTheDocument();
    });

    it("locks the choice and shows progress while it saves", () => {
        (useUpdateEnvironmentSettings as jest.Mock).mockReturnValue({
            mutate,
            isPending: true,
        });
        render(
            <MachineSizeSetting
                environmentId="env-1"
                setting={null}
                hasSetup
                canEdit
            />,
        );
        for (const radio of screen.getAllByRole("radio"))
            expect(radio).toBeDisabled();
        expect(screen.getByRole("button", { name: /Save/ })).toBeDisabled();
    });

    it("toasts the error when the save fails", () => {
        render(
            <MachineSizeSetting
                environmentId="env-1"
                setting={null}
                hasSetup
                canEdit
            />,
        );
        fireEvent.click(screen.getByRole("radio", { name: /^Medium/ }));
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
        act(() => mutate.mock.calls[0][1].onError(new Error("boom")));
        expect(toast).toHaveBeenCalledWith(
            expect.objectContaining({
                variant: "danger",
                title: "Couldn't save the machine size",
            }),
        );
    });

    it("saves the chosen preset, and null to go back to the cell default", () => {
        const { unmount } = render(
            <MachineSizeSetting
                environmentId="env-1"
                setting={null}
                hasSetup
                canEdit
            />,
        );
        fireEvent.click(screen.getByRole("radio", { name: /^Large/ }));
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
        expect(mutate).toHaveBeenCalledWith(
            { environmentId: "env-1", machineSize: "large" },
            expect.anything(),
        );
        unmount();
        render(
            <MachineSizeSetting
                environmentId="env-1"
                setting="large"
                bootedAt={{ memoryMb: 16_384, cpus: 8 }}
                hasSetup
                canEdit
                selfHosted
            />,
        );
        fireEvent.click(screen.getByRole("radio", { name: /Host default/ }));
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
        expect(mutate).toHaveBeenLastCalledWith(
            { environmentId: "env-1", machineSize: null },
            expect.anything(),
        );
    });

    it("says when the last setup booted at another size, with the way to set it up again", () => {
        render(
            <MachineSizeSetting
                environmentId="env-1"
                setting="large"
                hasSetup
                canEdit
                setupAction={<button type="button">Set up again</button>}
            />,
        );
        expect(
            screen.getByText(
                /Set up again to switch from the host default to Large/,
            ),
        ).toBeInTheDocument();
        expect(
            screen.getByRole("button", { name: "Set up again" }),
        ).toBeInTheDocument();
    });

    it("is read-only for anyone but the org owner, and says so", () => {
        render(
            <MachineSizeSetting
                environmentId="env-1"
                setting="medium"
                hasSetup={false}
                canEdit={false}
            />,
        );
        for (const radio of screen.getAllByRole("radio"))
            expect(radio).toBeDisabled();
        expect(
            screen.getByText(/Only an organization owner can change the size/),
        ).toBeInTheDocument();
    });
});
