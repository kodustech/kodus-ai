/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
    cleanup,
    fireEvent,
    render,
    screen,
    waitFor,
} from "@testing-library/react";

import { CreditsWalletStrip } from "./credits-wallet";

const update = jest.fn();
const remove = jest.fn();
const toast = jest.fn();
const credits = {
    known: true,
    balanceUsd: 100,
    neverFunded: false,
    exhausted: false,
    low: false,
    packsUsd: [20, 50, 100, 500],
    markupPct: 7,
    minPurchaseUsd: 15,
    maxPurchaseUsd: 5000,
    autoTopUp: {
        enabled: true,
        thresholdUsd: 5,
        amountUsd: 50,
        paymentMethod: "Visa",
        lastAt: null,
        lastError: null,
        monthlyLimitUsd: 100,
        monthlyPurchasedUsd: 0,
        monthlyReservedUsd: 50,
        monthlyRemainingUsd: 50,
        monthlyLimitReached: false,
        resetsAt: "2027-01-01T00:00:00.000Z",
    },
};
jest.mock("next/navigation", () => ({
    useRouter: () => ({ refresh: jest.fn(), replace: jest.fn() }),
    useSearchParams: () => new URLSearchParams(),
}));
jest.mock("../_hooks/use-kodus-credit-balance", () => ({
    useKodusCreditBalance: () => credits,
    kodusCreditBalanceKey: (team: string) => ["kodus-credits", "balance", team],
    KODUS_CREDITS_PATH: "/byok#kodus",
}));
jest.mock("src/core/providers/selected-team-context", () => ({
    useSelectedTeamId: () => ({ teamId: "team-1" }),
}));
jest.mock("@services/permissions/hooks", () => ({ usePermission: () => true }));
jest.mock("@services/kodus-credits/fetch", () => ({
    listKodusCreditCharges: jest.fn(async () => []),
}));
jest.mock("@components/ui/toaster/use-toast", () => ({
    toast: (...args: unknown[]) => toast(...args),
}));
jest.mock("src/features/ee/subscription/_actions/credits", () => ({
    updateCreditAutoTopUpAction: (...args: unknown[]) => update(...args),
    removeCreditPaymentMethodAction: (...args: unknown[]) => remove(...args),
    listCreditLedgerAction: jest.fn(async () => []),
}));

beforeAll(() => {
    // radix Select reaches for these DOM APIs that jsdom doesn't implement.
    Element.prototype.scrollIntoView = jest.fn();
    Element.prototype.hasPointerCapture = jest.fn(() => false);
    Element.prototype.releasePointerCapture = jest.fn();
});

describe("wallet pending-charge feedback", () => {
    beforeEach(() => {
        toast.mockClear();
        update.mockReset().mockResolvedValue({
            saveError:
                "Resolve the previous charge before changing its amount or card",
        });
        remove.mockReset().mockResolvedValue({
            saveError:
                "Resolve the previous charge before changing its amount or card",
        });
    });
    function wallet() {
        const client = new QueryClient({
            defaultOptions: { queries: { retry: false } },
        });
        client.setQueryData(["kodus-credits", "balance", "team-1"], {
            autoTopUp: credits.autoTopUp,
        });
        render(
            <QueryClientProvider client={client}>
                <CreditsWalletStrip />
            </QueryClientProvider>,
        );
        return client;
    }

    it("keeps the saved cap and warns instead of claiming a pending change succeeded", async () => {
        const client = wallet();
        fireEvent.change(
            screen.getByRole("textbox", {
                name: /monthly auto top-up limit/i,
            }),
            { target: { value: "200" } },
        );
        fireEvent.click(screen.getByRole("button", { name: "Save limit" }));
        await waitFor(() =>
            expect(toast).toHaveBeenCalledWith({
                variant: "warning",
                title: "Previous top-up pending",
                description:
                    "Resolve the previous charge before changing its amount or card",
            }),
        );
        expect(
            client.getQueryData(["kodus-credits", "balance", "team-1"]),
        ).toEqual({ autoTopUp: credits.autoTopUp });
        expect(toast.mock.calls.some(([t]) => t.variant === "success")).toBe(
            false,
        );
        client.clear();
    });

    it("drops a refused amount so a later limit save sends the saved one", async () => {
        const client = wallet();
        fireEvent.click(
            screen.getByRole("combobox", { name: "Auto top-up amount" }),
        );
        fireEvent.click(await screen.findByRole("option", { name: "$100" }));
        await waitFor(() =>
            expect(update).toHaveBeenLastCalledWith(
                expect.objectContaining({ amountUsd: 100 }),
            ),
        );
        await waitFor(() =>
            expect(
                screen.getByRole("combobox", { name: "Auto top-up amount" }),
            ).toHaveTextContent("$50"),
        );

        fireEvent.change(
            screen.getByRole("textbox", { name: /monthly auto top-up limit/i }),
            { target: { value: "200" } },
        );
        fireEvent.click(screen.getByRole("button", { name: "Save limit" }));
        await waitFor(() =>
            expect(update).toHaveBeenLastCalledWith(
                expect.objectContaining({ monthlyLimitUsd: 200, amountUsd: 50 }),
            ),
        );
        client.clear();
    });

    it("does not announce card removal while the provider attempt is pending", async () => {
        const client = wallet();
        fireEvent.click(screen.getByRole("button", { name: /^Remove$/ }));
        await waitFor(() =>
            expect(toast).toHaveBeenCalledWith({
                variant: "warning",
                title: "Previous top-up pending",
                description:
                    "Resolve the previous charge before changing its amount or card",
            }),
        );
        expect(toast.mock.calls.some(([t]) => t.title === "Card removed")).toBe(
            false,
        );
        client.clear();
    });
});

describe("top-up quote", () => {
    const original = { ...credits };
    afterEach(() => Object.assign(credits, original));

    function wallet() {
        const client = new QueryClient({
            defaultOptions: { queries: { retry: false } },
        });
        render(
            <QueryClientProvider client={client}>
                <CreditsWalletStrip />
            </QueryClientProvider>,
        );
        return client;
    }

    it("quotes the fee billing states", () => {
        Object.assign(credits, { markupPct: 7, quoteLoading: false });
        const client = wallet();
        // default pack is $50 → $53.50 with billing's 7%
        expect(
            screen.getByRole("button", { name: "Top up $53.50" }),
        ).toBeEnabled();
        expect(
            screen.getByText(/Adds \$50\.00 in credits · 7% fee included/),
        ).toBeInTheDocument();
        client.clear();
    });

    it("quotes no fee and holds buying until billing states one (#3022)", () => {
        Object.assign(credits, { markupPct: undefined, quoteLoading: true });
        const client = wallet();
        expect(screen.getByRole("button", { name: "Top up" })).toBeDisabled();
        expect(screen.getByText("Loading price…")).toBeInTheDocument();
        expect(screen.queryByText(/\d+% fee/)).not.toBeInTheDocument();
        expect(screen.queryByText(/\d+% platform fee/)).not.toBeInTheDocument();
        client.clear();
    });

    it("shows the 'Kodus model is set up' banner only to orgs with one", () => {
        Object.assign(credits, {
            markupPct: 10,
            quoteLoading: false,
            neverFunded: true,
            exhausted: true,
            balanceUsd: 0,
            usesKodusProvider: false,
        });
        const client = wallet();
        expect(
            screen.queryByTestId("kodus-credits-never-funded"),
        ).not.toBeInTheDocument();
        client.clear();
        cleanup();

        Object.assign(credits, { usesKodusProvider: true });
        const again = wallet();
        expect(
            screen.getByTestId("kodus-credits-never-funded"),
        ).toBeInTheDocument();
        again.clear();
    });

    it("says the price is unavailable when billing answered without a fee", () => {
        Object.assign(credits, { markupPct: undefined, quoteLoading: false });
        const client = wallet();
        expect(screen.getByRole("button", { name: "Top up" })).toBeDisabled();
        expect(screen.getByText("Price unavailable")).toBeInTheDocument();
        client.clear();
    });
});
