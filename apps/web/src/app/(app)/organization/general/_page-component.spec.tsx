/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { toast } from "@components/ui/toaster/use-toast";
import { createOrUpdateOrganizationParameter } from "@services/organizationParameters/fetch";
import {
    setFixedEgressIp,
    type FixedEgressIp,
} from "@services/organizationParameters/fixedEgressIp";
import { updateOrganizationName } from "@services/organizations/update-name";
import {
    OrganizationParametersConfigKey,
    Timezone,
} from "@services/parameters/types";
import {
    act,
    fireEvent,
    render,
    screen,
    waitFor,
} from "@testing-library/react";
import { FeatureFlagsProvider } from "src/app/(app)/settings/_components/context";
import { revalidateServerSidePath } from "src/core/utils/revalidate-server-side";

import { GeneralOrganizationSettingsPage } from "./_page-component";

jest.mock("next/navigation", () => ({
    useRouter: () => ({ refresh: jest.fn() }),
}));
jest.mock("@services/organizationParameters/fetch", () => ({
    createOrUpdateOrganizationParameter: jest.fn().mockResolvedValue({}),
}));
jest.mock("@services/organizations/update-name", () => ({
    updateOrganizationName: jest.fn().mockResolvedValue({ name: "R10" }),
}));
jest.mock("src/core/utils/revalidate-server-side", () => ({
    revalidateServerSidePath: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("@components/ui/toaster/use-toast", () => ({ toast: jest.fn() }));
jest.mock("@services/organizationParameters/fixedEgressIp", () => ({
    setFixedEgressIp: jest.fn(),
}));
jest.mock("@services/permissions/hooks", () => ({
    usePermission: () => true,
}));
jest.mock("src/core/utils/self-hosted", () => ({ isSelfHosted: false }));

// Radix's Switch measures itself; jsdom has no ResizeObserver.
global.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
};

const NO_FIXED_IP: FixedEgressIp = {
    available: false,
    allowedByPlan: false,
    enabled: false,
};

const renderPage = (
    reviewCommandModes: {
        heavyBlocked: boolean;
        ultraBlocked: boolean;
    } | null = {
        heavyBlocked: false,
        ultraBlocked: false,
    },
    fixedEgressIp: FixedEgressIp = NO_FIXED_IP,
    ultraReview = true,
    /** Null: the name could not be read. */
    organizationName: string | null = "Acme",
) =>
    render(
        <FeatureFlagsProvider featureFlags={{ ultraReview }}>
            <GeneralOrganizationSettingsPage
                email="owner@acme.dev"
                organizationName={organizationName ?? undefined}
                timezone={Timezone.NEW_YORK}
                autoJoinConfig={{ enabled: false, domains: ["acme.dev"] }}
                reviewCommandModes={reviewCommandModes ?? undefined}
                fixedEgressIp={fixedEgressIp}
            />
        </FeatureFlagsProvider>,
    );

describe("General settings — review mode commands", () => {
    beforeEach(() => jest.clearAllMocks());

    it("shows both commands allowed when nothing is stored", () => {
        renderPage();
        expect(
            screen.getByRole("switch", {
                name: "Allow Heavy review by command",
            }),
        ).toBeChecked();
        expect(
            screen.getByRole("switch", {
                name: "Allow Ultra review by command",
            }),
        ).toBeChecked();
    });

    it("outside the Ultra alpha, shows no Ultra command switch", () => {
        renderPage(undefined, NO_FIXED_IP, false);
        expect(
            screen.getByRole("switch", {
                name: "Allow Heavy review by command",
            }),
        ).toBeInTheDocument();
        expect(
            screen.queryByRole("switch", {
                name: "Allow Ultra review by command",
            }),
        ).not.toBeInTheDocument();
        expect(screen.queryByText(/--ultra/)).not.toBeInTheDocument();
    });

    it("shows the switches unknown, and the rest of the page, when they could not be read", () => {
        renderPage(null, {
            available: true,
            allowedByPlan: true,
            enabled: false,
            fixedIp: "203.0.113.10",
        });
        expect(screen.getByRole("alert")).toHaveTextContent(
            "These settings could not be loaded.",
        );
        for (const name of [
            "Allow Heavy review by command",
            "Allow Ultra review by command",
        ]) {
            expect(screen.getByRole("switch", { name })).toBeDisabled();
        }
        // The rest of the page is still there, and still usable.
        expect(screen.getByLabelText("Timezone")).toBeInTheDocument();
        expect(
            screen.getByRole("switch", { name: "Auto join by email domain" }),
        ).toBeEnabled();
        expect(
            screen.getByRole("switch", { name: "Fixed outbound IP" }),
        ).toBeEnabled();
    });

    it("saves a command turned off as blocked, and only that parameter", async () => {
        renderPage({ heavyBlocked: true, ultraBlocked: false });
        expect(
            screen.getByRole("switch", {
                name: "Allow Heavy review by command",
            }),
        ).not.toBeChecked();

        fireEvent.click(
            screen.getByRole("switch", {
                name: "Allow Ultra review by command",
            }),
        );
        await act(async () => {
            fireEvent.submit(
                screen
                    .getByRole("switch", {
                        name: "Allow Ultra review by command",
                    })
                    .closest("form")!,
            );
        });

        expect(createOrUpdateOrganizationParameter).toHaveBeenCalledTimes(1);
        expect(createOrUpdateOrganizationParameter).toHaveBeenCalledWith(
            OrganizationParametersConfigKey.REVIEW_COMMAND_MODES_CONFIG,
            { heavyBlocked: true, ultraBlocked: true },
        );
    });
});

describe("General settings — fixed outbound IP", () => {
    beforeEach(() => jest.clearAllMocks());

    const paid: FixedEgressIp = {
        available: true,
        allowedByPlan: true,
        enabled: false,
        savedOn: false,
        inRollout: true,
        fixedIp: "203.0.113.10",
    };

    it("shows the organization's fixed outbound IP card on this page", () => {
        renderPage(undefined, paid);
        expect(screen.getByText("Fixed outbound IP")).toBeInTheDocument();
        expect(screen.getByText("203.0.113.10")).toBeInTheDocument();
    });

    it("copying the IP does not submit the page's form", async () => {
        renderPage(undefined, paid);
        await act(async () => {
            fireEvent.click(screen.getByRole("button", { name: "Copy" }));
        });
        expect(createOrUpdateOrganizationParameter).not.toHaveBeenCalled();
    });

    it("saves the switch on its own, without the page's Save", async () => {
        (setFixedEgressIp as jest.Mock).mockResolvedValue({
            ...paid,
            enabled: true,
            savedOn: true,
        });
        renderPage(undefined, paid);
        await act(async () => {
            fireEvent.click(
                screen.getByRole("switch", { name: "Fixed outbound IP" }),
            );
        });
        expect(setFixedEgressIp).toHaveBeenCalledWith({ enabled: true });
        expect(createOrUpdateOrganizationParameter).not.toHaveBeenCalled();
    });
});

describe("General settings — organization name", () => {
    beforeEach(() => jest.clearAllMocks());

    const nameInput = () => screen.getByLabelText("Name") as HTMLInputElement;

    const typeName = async (value: string) => {
        await act(async () => {
            fireEvent.change(nameInput(), { target: { value } });
        });
    };

    const submit = async () => {
        await act(async () => {
            fireEvent.submit(nameInput().closest("form")!);
        });
    };

    it("shows the stored name before the timezone", () => {
        renderPage();
        expect(nameInput()).toHaveValue("Acme");
        expect(
            nameInput().compareDocumentPosition(
                screen.getByLabelText("Timezone"),
            ) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
    });

    it("saves a name with digits, trimmed, and refreshes every layout", async () => {
        renderPage();
        await typeName("  R10  ");
        await submit();

        expect(updateOrganizationName).toHaveBeenCalledWith("R10");
        expect(createOrUpdateOrganizationParameter).not.toHaveBeenCalled();
        expect(revalidateServerSidePath).toHaveBeenCalledWith("/", "layout");
    });

    it.each([
        ["", "The organization name is required."],
        ["   ", "The organization name is required."],
        ["123456", "The organization name must contain at least one letter."],
        [
            "a".repeat(101),
            "The organization name must have at most 100 characters.",
        ],
    ])("rejects %j without saving", async (value, message) => {
        renderPage();
        await typeName(value);
        await waitFor(() =>
            expect(screen.getByText(message)).toBeInTheDocument(),
        );
        await submit();

        expect(updateOrganizationName).not.toHaveBeenCalled();
    });

    it("lets other settings save when the stored name breaks the rename rule", async () => {
        renderPage(
            { heavyBlocked: true, ultraBlocked: false },
            NO_FIXED_IP,
            true,
            "123456",
        );
        fireEvent.click(
            screen.getByRole("switch", {
                name: "Allow Ultra review by command",
            }),
        );
        await submit();

        expect(updateOrganizationName).not.toHaveBeenCalled();
        expect(createOrUpdateOrganizationParameter).toHaveBeenCalledTimes(1);
        expect(createOrUpdateOrganizationParameter).toHaveBeenCalledWith(
            OrganizationParametersConfigKey.REVIEW_COMMAND_MODES_CONFIG,
            { heavyBlocked: true, ultraBlocked: true },
        );
    });

    it("keeps an edit made while the save was pending", async () => {
        let finish!: () => void;
        (updateOrganizationName as jest.Mock).mockReturnValueOnce(
            new Promise<void>((resolve) => {
                finish = resolve;
            }),
        );
        renderPage();
        await typeName("R10");
        await submit();
        await typeName("R10 Labs");
        await act(async () => finish());

        expect(nameInput()).toHaveValue("R10 Labs");
        // Still unsaved against the new baseline: Save stays available.
        expect(screen.getByRole("button", { name: "Reset" })).toBeEnabled();
    });

    it("refreshes every layout after a rename even when another setting fails", async () => {
        (
            createOrUpdateOrganizationParameter as jest.Mock
        ).mockRejectedValueOnce(new Error("parameter save failed"));
        renderPage({ heavyBlocked: true, ultraBlocked: false });
        await typeName("R10");
        fireEvent.click(
            screen.getByRole("switch", {
                name: "Allow Ultra review by command",
            }),
        );
        await submit();

        expect(updateOrganizationName).toHaveBeenCalledWith("R10");
        expect(revalidateServerSidePath).toHaveBeenCalledWith("/", "layout");
        expect(toast).toHaveBeenCalledWith(
            expect.objectContaining({
                description: "parameter save failed",
                variant: "danger",
            }),
        );

        // The saved name is the new baseline: Reset keeps it and only undoes
        // the setting that failed.
        await act(async () => {
            fireEvent.click(screen.getByRole("button", { name: "Reset" }));
        });
        expect(nameInput()).toHaveValue("R10");
        expect(
            screen.getByRole("switch", {
                name: "Allow Ultra review by command",
            }),
        ).toBeChecked();
    });

    it("does not send the name when only another setting changed", async () => {
        renderPage({ heavyBlocked: true, ultraBlocked: false });
        fireEvent.click(
            screen.getByRole("switch", {
                name: "Allow Ultra review by command",
            }),
        );
        await submit();

        expect(updateOrganizationName).not.toHaveBeenCalled();
        expect(revalidateServerSidePath).toHaveBeenCalledWith(
            "/organization/general",
            undefined,
        );
    });

    it("shows the name unknown and never saves it when it could not be read", async () => {
        renderPage(undefined, NO_FIXED_IP, true, null);
        expect(nameInput()).toBeDisabled();
        expect(
            screen.getByText(
                "The name could not be loaded. Reload the page to try again.",
            ),
        ).toBeInTheDocument();

        fireEvent.click(
            screen.getByRole("switch", {
                name: "Allow Heavy review by command",
            }),
        );
        await submit();

        expect(updateOrganizationName).not.toHaveBeenCalled();
        expect(createOrUpdateOrganizationParameter).toHaveBeenCalledTimes(1);
        expect(createOrUpdateOrganizationParameter).toHaveBeenCalledWith(
            OrganizationParametersConfigKey.REVIEW_COMMAND_MODES_CONFIG,
            { heavyBlocked: true, ultraBlocked: false },
        );
    });
});
