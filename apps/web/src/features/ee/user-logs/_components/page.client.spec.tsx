/** @jest-environment jsdom */
import { runInThisContext } from "node:vm";
import { getUserLogs } from "@services/userLogs/fetch";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { AxiosError, AxiosHeaders } from "axios";
import { BLOCKED_BEFORE_API_MESSAGE } from "src/core/utils/blocked-before-api";

import { UserLogsPageClient } from "./page.client";

jest.mock("@services/userLogs/fetch", () => ({ getUserLogs: jest.fn() }));
jest.mock("./date-range-filter", () => ({
    DateRangeFilter: ({
        onDateRangeChange,
    }: {
        onDateRangeChange: (range: { from: string; to: string }) => void;
    }) => (
        <button
            onClick={() =>
                onDateRangeChange({ from: "2026-11-12", to: "2026-11-13" })
            }>
            Pick range
        </button>
    ),
}));

const getUserLogsMock = getUserLogs as jest.Mock;

// Jest hands each spec a copy of `process.env`; only the real one moves the
// time zone `Date` uses.
const setTimeZone = (timeZone: string | undefined) =>
    runInThisContext(
        timeZone === undefined
            ? "delete process.env.TZ"
            : `process.env.TZ = ${JSON.stringify(timeZone)}`,
    );

const response = (description: string, total = 250) => ({
    logs: [
        {
            _uuid: description,
            _action: "edit",
            _userInfo: { userId: "1", userEmail: "dev@example.com" },
            _configLevel: "global",
            _changedData: [{ description, actionDescription: "Edited" }],
            _createdAt: "2026-11-12T12:00:00.000Z",
            _updatedAt: "2026-11-12T12:00:00.000Z",
        },
    ],
    total,
    page: 1,
    limit: 100,
    totalPages: Math.ceil(total / 100),
});

const answerAfter = (ms: number, value: unknown) =>
    getUserLogsMock.mockImplementation(
        () => new Promise((resolve) => setTimeout(resolve, ms, value)),
    );

// 12 and 13 Nov 2026, the mocked picker's range, at UTC-3.
const pickedRange = {
    startDate: "2026-11-12T03:00:00.000Z",
    endDate: "2026-11-14T02:59:59.999Z",
};

const pager = () => screen.getByText(/^Page \d/).textContent;
const lastParams = () => getUserLogsMock.mock.calls.at(-1)?.[0] ?? {};
const settle = async (ms = 0) => {
    await act(() => jest.advanceTimersByTimeAsync(ms));
    // The request of a debounced change starts when the first act() ends.
    await act(() => jest.advanceTimersByTimeAsync(0));
};
const click = async (name: string) => {
    fireEvent.click(screen.getByRole("button", { name }));
    await settle();
};
const type = (value: string) =>
    fireEvent.change(screen.getByPlaceholderText("Search logs..."), {
        target: { value },
    });

const renderPage = async () => {
    render(
        <QueryClientProvider
            client={
                new QueryClient({
                    defaultOptions: { queries: { retry: false } },
                })
            }>
            <UserLogsPageClient />
        </QueryClientProvider>,
    );
    await settle();
};

describe("UserLogsPageClient", () => {
    const originalTimeZone = process.env.TZ;

    beforeEach(() => {
        jest.useFakeTimers();
        setTimeZone("America/Sao_Paulo");
        getUserLogsMock.mockReset().mockResolvedValue(response("First page"));
    });

    afterEach(() => {
        setTimeZone(originalTimeZone);
        jest.useRealTimers();
    });

    it("asks the API for the chosen days in the viewer's time zone", async () => {
        await renderPage();
        await click("Pick range");

        expect(lastParams()).toEqual({ page: 1, limit: 100, ...pickedRange });
    });

    it("searches in the API once the typing settles", async () => {
        await renderPage();
        expect(lastParams()).toEqual({ page: 1, limit: 100 });

        type("ol");
        await settle(100);
        type("old rule");
        await settle(1000);

        expect(getUserLogsMock).toHaveBeenCalledTimes(2);
        expect(lastParams()).toEqual({
            page: 1,
            limit: 100,
            search: "old rule",
        });

        type("");
        await settle(1000);
        expect(lastParams()).toEqual({ page: 1, limit: 100 });
    });

    it("shows what the API returned without filtering it again", async () => {
        await renderPage();
        getUserLogsMock.mockResolvedValue(response("Unrelated text"));
        type("old rule");
        await settle(1000);

        expect(screen.getByText("Unrelated text")).toBeTruthy();
    });

    it("requests the next page and returns to the first on a filter change", async () => {
        await renderPage();
        await click("Next");
        expect(lastParams()).toEqual({ page: 2, limit: 100 });
        expect(pager()).toBe("Page 2 of 3 · 250 rows");

        await click("Pick range");
        expect(lastParams()).toEqual({ page: 1, limit: 100, ...pickedRange });

        await click("Next");
        expect(lastParams()).toEqual({ page: 2, limit: 100, ...pickedRange });
        const requests = getUserLogsMock.mock.calls.length;
        type("rule");
        await settle(1000);
        expect(getUserLogsMock).toHaveBeenCalledTimes(requests + 1);
        expect(lastParams()).toEqual({
            page: 1,
            limit: 100,
            search: "rule",
            ...pickedRange,
        });
    });

    it.each([
        ["range", () => click("Pick range"), pickedRange],
        [
            "search",
            async () => {
                type("rule");
                await settle(400);
            },
            { search: "rule" },
        ],
    ])(
        "offers no next page of the old result while a new %s loads",
        async (_filter, changeFilter, filters) => {
            await renderPage();
            answerAfter(500, response("Match", 5));
            await changeFilter();

            const next = screen.queryByRole("button", { name: "Next" });
            if (next) fireEvent.click(next);
            await settle(1000);

            expect(lastParams()).toEqual({ page: 1, limit: 100, ...filters });
            expect(screen.getByText("Match")).toBeTruthy();
            expect(screen.queryByText("No results found.")).toBeNull();
        },
    );

    it("keeps the pager while a page of the same result loads", async () => {
        await renderPage();
        answerAfter(500, response("Other page"));

        await click("Next");
        expect(pager()).toBe("Page 2 of 3 · 250 rows");
        await click("Next");
        await settle(1000);

        expect(lastParams()).toEqual({ page: 3, limit: 100 });
        expect(pager()).toBe("Page 3 of 3 · 250 rows");
    });

    it("ignores a response that arrives after a newer one", async () => {
        await renderPage();
        let answerOld: ((value: unknown) => void) | undefined;
        getUserLogsMock.mockReturnValueOnce(
            new Promise((resolve) => (answerOld = resolve)),
        );
        await click("Pick range");
        getUserLogsMock.mockResolvedValue(response("Newer"));
        type("rule");
        await settle(1000);

        answerOld?.(response("Older"));
        await settle();

        expect(screen.getByText("Newer")).toBeTruthy();
        expect(screen.queryByText("Older")).toBeNull();
    });

    it("replaces the rows with an error when a request fails, and retries", async () => {
        await renderPage();
        expect(screen.getByText("First page")).toBeTruthy();

        getUserLogsMock.mockRejectedValueOnce(new Error("boom"));
        await click("Pick range");

        expect(screen.queryByText("First page")).toBeNull();
        expect(screen.queryByText("No results found.")).toBeNull();
        expect(
            screen.getByText("Could not load the activity logs."),
        ).toBeTruthy();

        await click("Try again");
        expect(screen.getByText("First page")).toBeTruthy();
    });

    const forbidden = (data: unknown) => {
        const config = { headers: new AxiosHeaders() };
        return new AxiosError("403", "ERR_BAD_REQUEST", config, null, {
            status: 403,
            statusText: "Forbidden",
            headers: {},
            config,
            data,
        });
    };

    it("tells a search the firewall refused from a failed request", async () => {
        await renderPage();
        getUserLogsMock.mockRejectedValueOnce(
            forbidden("<html><h1>403 Forbidden</h1></html>"),
        );
        type("' OR 1=1 --");
        await settle(1000);

        expect(screen.getByText(BLOCKED_BEFORE_API_MESSAGE)).toBeTruthy();
        expect(screen.queryByText("First page")).toBeNull();
        expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();

        type("rule");
        await settle(1000);
        expect(screen.getByText("First page")).toBeTruthy();
    });

    it("keeps the generic error for a 403 of the API itself", async () => {
        getUserLogsMock.mockRejectedValueOnce(
            forbidden({ statusCode: 403, message: "Forbidden resource" }),
        );
        await renderPage();

        expect(
            screen.getByText("Could not load the activity logs."),
        ).toBeTruthy();
        expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    });
});
