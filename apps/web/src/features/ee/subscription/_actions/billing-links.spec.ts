import {
    createCheckoutSession,
    createManageBillingLink,
} from "../_services/billing/fetch";
import { createCheckoutSessionAction } from "./create-checkout-session";
import { createManageBillingLinkAction } from "./create-manage-billing-link";

/**
 * The checkout and the billing portal links are made only for a caller who
 * manages billing.
 */
jest.mock("../_services/billing/fetch", () => ({
    createCheckoutSession: jest.fn(),
    createManageBillingLink: jest.fn(),
}));
jest.mock("../_services/billing/billing-connection.server", () => ({
    getBillingConnectionId: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("src/core/utils/gate-hit", () => ({
    captureCheckoutStarted: jest.fn(),
}));

// What the API answers when asked whether the caller manages billing.
const canAccessMock = jest.fn();
jest.mock("@services/permissions/fetch", () => ({
    canAccess: (...args: unknown[]) => canAccessMock(...args),
}));

const checkout = createCheckoutSession as jest.MockedFunction<
    typeof createCheckoutSession
>;
const portal = createManageBillingLink as jest.MockedFunction<
    typeof createManageBillingLink
>;

describe("billing link actions", () => {
    beforeEach(() => {
        jest.spyOn(console, "error").mockImplementation(() => undefined);
        checkout.mockResolvedValue({ url: "https://checkout.example/c" });
        portal.mockResolvedValue({ url: "https://portal.example/p" });
    });
    afterEach(() => jest.clearAllMocks());

    const actions = [
        [
            "checkout session",
            () =>
                createCheckoutSessionAction({
                    teamId: "team-1",
                    planId: "plan-1",
                    quantity: 3,
                }),
            checkout,
        ],
        [
            "billing portal link",
            () => createManageBillingLinkAction({ teamId: "team-1" }),
            portal,
        ],
    ] as const;

    it.each(actions)(
        "makes a %s for a caller who manages billing",
        async (_label, run, upstream) => {
            canAccessMock.mockResolvedValue({ canAccess: true });

            await expect(run()).resolves.toEqual({
                url: expect.stringContaining("https://"),
            });

            expect(canAccessMock).toHaveBeenCalledWith("billing", "update");
            expect(upstream).toHaveBeenCalledTimes(1);
        },
    );

    it.each(actions)(
        "makes no %s for a caller who does not manage billing",
        async (_label, run, upstream) => {
            canAccessMock.mockResolvedValue(false);

            await expect(run()).rejects.toThrow("FORBIDDEN");

            expect(upstream).not.toHaveBeenCalled();
        },
    );

    it.each(actions)(
        "makes no %s when the permission cannot be read",
        async (_label, run, upstream) => {
            canAccessMock.mockRejectedValue(new Error("down"));

            await expect(run()).rejects.toThrow("FORBIDDEN");

            expect(upstream).not.toHaveBeenCalled();
        },
    );
});
