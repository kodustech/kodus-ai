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
        expect(
            screen.queryByRole("button", { name: "Save" }),
        ).not.toBeInTheDocument();
        expect(screen.queryByText(/Set it up again/)).not.toBeInTheDocument();
    });

    it("disables the sizes nothing on the installation runs or the plan leaves out, with what the customer can do, and never saves them", () => {
        render(
            <MachineSizeSetting
                environmentId="env-1"
                setting={null}
                hasSetup={false}
                canEdit
                offer={{
                    defaultPreset: "small",
                    unavailable: {
                        large: {
                            reason: "unserved",
                            message: "L is not available on this installation.",
                        },
                        xlarge: {
                            reason: "plan",
                            message:
                                "XL is above this plan's largest size (L).",
                        },
                    },
                }}
            />,
        );
        expect(
            screen.getByRole("radio", {
                name: /^S\b.*8 GB · 4 CPUs · Default/,
            }),
        ).toBeChecked();
        expect(screen.getByRole("radio", { name: /^M\b/ })).toBeEnabled();
        const large = screen.getByRole("radio", { name: /^L\b/ });
        expect(large).toBeDisabled();
        expect(large).toHaveAccessibleDescription(
            "Not available yet. Contact us to turn it on",
        );
        expect(
            screen.getByRole("radio", { name: /^XL\b/ }),
        ).toHaveAccessibleDescription("Not included in your plan");
        fireEvent.click(large);
        expect(mutate).not.toHaveBeenCalled();
    });

    // Behavior: "Not available on this installation" told nobody what to do. Self-hosted, the sizes come from the account.
    it("on a self-hosted installation, says to raise the provider account's limit or add a pool", () => {
        render(
            <MachineSizeSetting
                environmentId="env-1"
                setting={null}
                hasSetup={false}
                canEdit
                selfHostedInstall
                offer={{
                    defaultPreset: "small",
                    unavailable: {
                        xlarge: {
                            reason: "unserved",
                            message: "XL is not available here.",
                        },
                    },
                }}
            />,
        );
        expect(
            screen.getByRole("radio", { name: /^XL\b/ }),
        ).toHaveAccessibleDescription(
            "Raise your provider account's limit or add a pool of this size",
        );
    });

    // Behavior: a size saved before the installation stopped offering it is never changed for the customer: it stays
    // selected and says why nothing starts and what to do.
    it("keeps a saved size that is no longer offered, and says nothing starts until another is chosen", () => {
        render(
            <MachineSizeSetting
                environmentId="env-1"
                setting="large"
                runningAt={{ memoryMb: 32_768, cpus: 8 }}
                hasSetup
                canEdit
                offer={{
                    defaultPreset: "small",
                    unavailable: {
                        large: {
                            reason: "unserved",
                            message: "L is not available here.",
                        },
                    },
                }}
            />,
        );
        expect(screen.getByRole("radio", { name: /^L\b/ })).toBeChecked();
        expect(screen.getByRole("status")).toHaveTextContent(
            /L · 32 GB · 8 CPUs is saved but cannot run here now, so setups and Runs do not start\. Choose another size, or contact us to turn it on\./,
        );
    });

    it("says a size that runs on a larger machine while its own has none", () => {
        render(
            <MachineSizeSetting
                environmentId="env-1"
                setting={null}
                hasSetup={false}
                canEdit
                offer={{
                    defaultPreset: "small",
                    unavailable: {},
                    runsOn: { small: "large", medium: "large" },
                }}
            />,
        );
        expect(screen.getByText(/^S$/).closest("label")).toHaveTextContent(
            /Runs on an L machine for now/,
        );
        expect(screen.getByText(/^L$/).closest("label")).not.toHaveTextContent(
            /for now/,
        );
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
        expect(
            screen.getByRole("radio", { name: /Host default/ }),
        ).toBeChecked();
    });

    it("says an environment that runs at the host default is not on the default S yet", () => {
        render(
            <MachineSizeSetting
                environmentId="env-1"
                setting={null}
                runningAt={null}
                hasSetup
                canEdit
                offer={{ defaultPreset: "small", unavailable: {} }}
            />,
        );
        expect(screen.getByText(/^Runs on/)).toHaveTextContent(
            "Runs on the host default.",
        );
        expect(
            screen.getByText(
                /S · 8 GB · 4 CPUs is saved but not in use yet\. Set up again to move to it\./,
            ),
        ).toBeInTheDocument();
    });

    // Behavior (dev 2026-12-17): the card said only "set up again to switch", far from the setup action. It always says what
    // the Runs use now, and while the setup on the new size runs, where it goes.
    it("always says what the Runs use now and, while the setup on the new size runs, where it moves", () => {
        const { rerender } = render(
            <MachineSizeSetting
                environmentId="env-1"
                setting="medium"
                runningAt={{ memoryMb: 16_384, cpus: 4 }}
                hasSetup
                canEdit
                setupAction={<button type="button">Set up again</button>}
            />,
        );
        expect(screen.getByText(/^Runs on/)).toHaveTextContent(
            "Runs on M · 16 GB · 4 CPUs.",
        );
        expect(screen.queryByText(/Moving to/)).not.toBeInTheDocument();
        expect(screen.queryByText(/not in use yet/)).not.toBeInTheDocument();
        rerender(
            <MachineSizeSetting
                environmentId="env-1"
                setting="large"
                runningAt={{ memoryMb: 16_384, cpus: 4 }}
                setupRunning
                setupTarget={{ memoryMb: 32_768, cpus: 8 }}
                hasSetup
                canEdit
                setupAction={<button type="button">Set up again</button>}
            />,
        );
        expect(screen.getByText(/^Runs on/)).toHaveTextContent(
            "Runs on M · 16 GB · 4 CPUs.",
        );
        expect(
            screen.getByText(
                /Moving to L · 32 GB · 8 CPUs: the setup on it is running\./,
            ),
        ).toBeInTheDocument();
        expect(screen.queryByText(/not in use yet/)).not.toBeInTheDocument();
        // Requested, not picked up by the worker yet: it goes to the saved size.
        rerender(
            <MachineSizeSetting
                environmentId="env-1"
                setting="large"
                runningAt={{ memoryMb: 16_384, cpus: 4 }}
                setupRunning
                hasSetup
                canEdit
            />,
        );
        expect(
            screen.getByText(/Moving to L · 32 GB · 8 CPUs/),
        ).toBeInTheDocument();
    });

    it("says a saved size a running setup does not go to waits for the next setup, without a second setup action", () => {
        render(
            <MachineSizeSetting
                environmentId="env-1"
                setting="xlarge"
                runningAt={{ memoryMb: 8_192, cpus: 4 }}
                setupRunning
                setupTarget={{ memoryMb: 16_384, cpus: 4 }}
                hasSetup
                canEdit
                setupAction={<button type="button">Set up again</button>}
            />,
        );
        expect(
            screen.getByText(/Moving to M · 16 GB · 4 CPUs/),
        ).toBeInTheDocument();
        expect(
            screen.getByText(
                /XL · 64 GB · 8 CPUs is saved but not in use yet\. Set up again when the running setup ends to move to it\./,
            ),
        ).toBeInTheDocument();
        expect(
            screen.queryByRole("button", { name: "Set up again" }),
        ).not.toBeInTheDocument();
    });

    it("says what saving did: the setup on the new size started, or one was already running", () => {
        render(
            <MachineSizeSetting
                environmentId="env-1"
                setting="small"
                runningAt={{ memoryMb: 8_192, cpus: 4 }}
                hasSetup
                canEdit
            />,
        );
        fireEvent.click(screen.getByRole("radio", { name: /^M\b/ }));
        act(() =>
            mutate.mock.calls[0][1].onSuccess({ machineSizeSetup: "started" }),
        );
        expect(toast).toHaveBeenLastCalledWith(
            expect.objectContaining({
                title: "Moving to M · 16 GB · 4 CPUs",
                description: expect.stringMatching(
                    /setup on the new size started/,
                ),
            }),
        );
        act(() =>
            mutate.mock.calls[0][1].onSuccess({
                machineSizeSetup: "in_flight",
            }),
        );
        expect(toast).toHaveBeenLastCalledWith(
            expect.objectContaining({
                title: "Machine size saved",
                description: expect.stringMatching(
                    /already running.*set up again to move to M/,
                ),
            }),
        );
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
            screen.getByRole("radio", {
                name: /^S\b.*8 GB · 4 CPUs.*\$0\.002 \/ min/,
            }),
        ).toBeInTheDocument();
        expect(
            screen.getByRole("radio", {
                name: /^M\b.*16 GB · 4 CPUs.*\$0\.003 \/ min/,
            }),
        ).toBeInTheDocument();
        expect(
            screen.getByRole("radio", {
                name: /^L\b.*32 GB · 8 CPUs.*\$0\.006 \/ min/,
            }),
        ).toBeInTheDocument();
        expect(
            screen.getByRole("radio", {
                name: /^XL\b.*64 GB · 8 CPUs.*\$0\.010 \/ min/,
            }),
        ).toBeInTheDocument();
        expect(
            screen.queryByText(/limits of your host/),
        ).not.toBeInTheDocument();
    });

    // Behavior: the card showed only the VM's RAM; live cells grant less (the host keeps memory for Docker and the
    // Runtime), so a build sized to "8 GB" was refused or killed. Each size says what builds and services really get.
    it("says the memory builds and services can really use on each size", () => {
        render(
            <MachineSizeSetting
                environmentId="env-1"
                hasSetup={false}
                canEdit
            />,
        );
        expect(
            screen.getByRole("radio", { name: /^S\b.*About 5\.6 GB usable/ }),
        ).toBeInTheDocument();
        expect(
            screen.getByRole("radio", { name: /^M\b.*About 13\.5 GB usable/ }),
        ).toBeInTheDocument();
        expect(
            screen.getByRole("radio", { name: /^L\b.*About 29 GB usable/ }),
        ).toBeInTheDocument();
        expect(
            screen.getByRole("radio", { name: /^XL\b.*About 58\.6 GB usable/ }),
        ).toBeInTheDocument();
        expect(
            screen.getByText(/Usable memory is the VM's RAM less/),
        ).toBeInTheDocument();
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
                runningAt={{ memoryMb: 32_768, cpus: 8 }}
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

    it("says when the Runs use another size than the saved one and no setup moves it, with the way to set it up again", () => {
        render(
            <MachineSizeSetting
                environmentId="env-1"
                setting="large"
                hasSetup
                canEdit
                setupAction={<button type="button">Set up again</button>}
            />,
        );
        expect(screen.getByText(/^Runs on/)).toHaveTextContent(
            "Runs on the host default.",
        );
        expect(
            screen.getByText(/L · 32 GB · 8 CPUs is saved but not in use yet/),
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
