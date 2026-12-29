/** @jest-environment jsdom */
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";

import { useKodusCreditBalance } from "./use-kodus-credit-balance";

const getCreditBalanceAction = jest.fn();
let usesKodusProvider = false;

jest.mock("src/features/ee/subscription/_actions/credits", () => ({
    getCreditBalanceAction: (...args: unknown[]) =>
        getCreditBalanceAction(...args),
}));
jest.mock("src/features/ee/subscription/_hooks/use-kodus-credits", () => ({
    useKodusCredits: () => ({ usesKodusProvider, balanceUsd: 15 }),
}));
jest.mock("src/core/providers/selected-team-context", () => ({
    useSelectedTeamId: () => ({ teamId: "team-1" }),
}));
jest.mock("@services/organizationParameters/fetch", () => ({
    getBYOK: jest.fn(async () => null),
}));

const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider
        client={
            new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }>
        {children}
    </QueryClientProvider>
);

describe("useKodusCreditBalance fee (#3022)", () => {
    beforeEach(() => {
        usesKodusProvider = false;
        getCreditBalanceAction
            .mockReset()
            .mockResolvedValue({ balanceUsd: 15, markupPct: 7 });
    });

    it("asks billing for the fee when quoting, even with no Kodus model", async () => {
        const { result } = renderHook(
            () => useKodusCreditBalance({ quote: true }),
            { wrapper },
        );
        expect(result.current.markupPct).toBeUndefined();
        await waitFor(() => expect(result.current.markupPct).toBe(7));
        expect(getCreditBalanceAction).toHaveBeenCalledTimes(1);
    });

    it("does not call billing for chrome surfaces on orgs without a Kodus model, and guesses no fee", () => {
        const { result } = renderHook(() => useKodusCreditBalance(), {
            wrapper,
        });
        expect(getCreditBalanceAction).not.toHaveBeenCalled();
        expect(result.current.markupPct).toBeUndefined();
    });

    it("guesses no fee when billing omits it", async () => {
        getCreditBalanceAction.mockResolvedValue({ balanceUsd: 15 });
        const { result } = renderHook(
            () => useKodusCreditBalance({ quote: true }),
            { wrapper },
        );
        await waitFor(() => expect(result.current.quoteLoading).toBe(false));
        expect(result.current.markupPct).toBeUndefined();
    });
});
