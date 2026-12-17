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
    it("starts on S by default on Kodus Cloud and hides Host default", () => {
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
            screen.getByRole("radio", { name: /^S\b.*8 GB · 4 CPUs/ }),
        ).toBeChecked();
        expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
        expect(screen.queryByText(/Set it up again/)).not.toBeInTheDocument();
    });

    it("disables the sizes no machine of the installation serves or the plan leaves out, with a short reason, and never saves them", () => {
        render(
            <MachineSizeSetting
                environmentId="env-1"
                setting={null}
                hasSetup={false}
                canEdit
                offer={{
                    defaultPreset: "small",
                    unavailable: {
                        large: { reason: "unserved", message: "L is not available on this installation." },
                        xlarge: { reason: "plan", message: "XL is above this plan's largest size (L)." },
                    },
                }}
            />,
        );
        expect(screen.getByRole("radio", { name: /^S\b.*8 GB · 4 CPUs · Default/ })).toBeChecked();
        expect(screen.getByRole("radio", { name: /^M\b/ })).toBeEnabled();
        const large = screen.getByRole("radio", { name: /^L\b/ });
        expect(large).toBeDisabled();
        expect(large).toHaveAccessibleDescription("Not available on this installation");
        expect(screen.getByRole("radio", { name: /^XL\b/ })).toHaveAccessibleDescription("Not included in your plan");
        fireEvent.click(large);
        expect(mutate).not.toHaveBeenCalled();
    });

    it("offers Host default, selected, when the API says an unset size boots at the host's own size", () => {
        render(
            <MachineSizeSetting
                environmentId="env-1"
                setting={null}
                hasSetup={false}
                canEdit
                offer={{ defaultPreset: null, unavailable: {} }}
            />,
        );
        expect(screen.getByRole("radio", { name: /Host default/ })).toBeChecked();
    });

    it("says an environment booted at the host default moves to the default S on its next setup", () => {
        render(
            <MachineSizeSetting
                environmentId="env-1"
                setting={null}
                hasSetup
                canEdit
                offer={{ defaultPreset: "small", unavailable: {} }}
            />,
        );
        expect(screen.getByText(/Set up again to switch from\s+the host default\s+to S · 8 GB/)).toBeInTheDocument();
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
            screen.getByRole("radio", { name: /^M\b.*16 GB · 4 CPUs/ }),
        ).toBeChecked();
    });

    it("shows S, M, L, XL with their memory, CPUs, and per-minute prices", () => {
        render(
            <MachineSizeSetting
                environmentId="env-1"
                hasSetup={false}
                canEdit
            />,
        );
        expect(
            screen.getByRole("radio", { name: /^S\b.*8 GB · 4 CPUs.*\$0\.001 \/ min/ }),
        ).toBeInTheDocument();
        expect(
            screen.getByRole("radio", { name: /^M\b.*16 GB · 4 CPUs.*\$0\.002 \/ min/ }),
        ).toBeInTheDocument();
        expect(
            screen.getByRole("radio", { name: /^L\b.*32 GB · 4 CPUs.*\$0\.003 \/ min/ }),
        ).toBeInTheDocument();
        expect(
            screen.getByRole("radio", { name: /^XL\b.*64 GB · 8 CPUs.*\$0\.006 \/ min/ }),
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
        fireEvent.click(screen.getByRole("radio", { name: /^M\b/ }));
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
        fireEvent.click(screen.getByRole("radio", { name: /^L\b/ }));
        expect(mutate).toHaveBeenCalledWith(
            { environmentId: "env-1", machineSize: "large" },
            expect.anything(),
        );
        unmount();
        render(
            <MachineSizeSetting
                environmentId="env-1"
                setting="large"
                bootedAt={{ memoryMb: 32_768, cpus: 4 }}
                hasSetup
                canEdit
                selfHosted
            />,
        );
        fireEvent.click(screen.getByRole("radio", { name: /Host default/ }));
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
                /Set up again to switch from the host default to L/,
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
