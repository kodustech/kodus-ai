/** @jest-environment jsdom */
import type { ReactNode } from "react";
import { fetchEventSource } from "@microsoft/fetch-event-source";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { axiosAuthorized } from "src/core/utils/axios";

import { usePullRequestExecutionSSE, usePullRequestFiles } from "./hooks";

jest.mock("@microsoft/fetch-event-source", () => ({
    fetchEventSource: jest.fn(async () => {}),
    EventStreamContentType: "text/event-stream",
}));
jest.mock("src/core/utils/axios", () => ({
    axiosAuthorized: { fetcher: jest.fn() },
}));
jest.mock("./fetch", () => ({
    PULL_REQUEST_API: {
        GET_FILES: ({ repositoryName }: { repositoryName?: string }) =>
            repositoryName ? "/files/" + repositoryName : "/files",
    },
    PULL_REQUEST_SSE: { EXECUTION_EVENTS: "/stream" },
}));

it("backs off the Reviews stream, respects rate limits and retries auth failures slowly", async () => {
    const client = new QueryClient();
    renderHook(() => usePullRequestExecutionSSE(), {
        wrapper: ({ children }: { children: ReactNode }) => (
            <QueryClientProvider client={client}>
                {children}
            </QueryClientProvider>
        ),
    });
    const { onopen, onerror } = jest.mocked(fetchEventSource).mock.calls[0][1]!;
    const reply = (status: number, headers: Record<string, string> = {}) =>
        ({
            ok: status === 200,
            status,
            headers: new Headers(headers),
        }) as Response;
    expect(onerror!(new Error())).toBe(1000);
    expect(onerror!(new Error())).toBe(2000);
    await onopen!(reply(429, { "retry-after": "45" })).catch((error) =>
        expect(onerror!(error)).toBe(45000),
    );
    await expect(
        onopen!(reply(429, { "retry-after": "12.5" })).catch((error) =>
            onerror!(error),
        ),
    ).resolves.toBe(12500);
    await onopen!(reply(200, { "content-type": "text/event-stream" }));
    expect(onerror!(new Error())).toBe(1000);
    for (const status of [401, 403]) {
        await expect(
            onopen!(reply(status)).catch((error) => onerror!(error)),
        ).resolves.toBe(60_000);
    }
    await expect(
        onopen!(reply(403, { "retry-after": "120" })).catch((error) =>
            onerror!(error),
        ),
    ).resolves.toBe(120_000);
    await onopen!(reply(200, { "content-type": "text/event-stream" }));
    expect(onerror!(new Error())).toBe(1000);
});

it("isolates a late repository name from the failed fallback lookup", async () => {
    const client = new QueryClient();
    const fetcher = jest.mocked(axiosAuthorized.fetcher);
    fetcher
        .mockRejectedValueOnce(new Error("lookup failed"))
        .mockResolvedValueOnce({ data: [] });
    const { result, rerender } = renderHook(
        ({ name }: { name?: string }) =>
            usePullRequestFiles("repo", 1, "team", name, true),
        {
            initialProps: { name: undefined as string | undefined },
            wrapper: ({ children }: { children: ReactNode }) => (
                <QueryClientProvider client={client}>
                    {children}
                </QueryClientProvider>
            ),
        },
    );
    await waitFor(() => expect(result.current.isError).toBe(true));
    rerender({ name: "late" });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
        "/files",
        "/files/late",
    ]);
    client.clear();
});

it("waits for the fallback to settle before fetching a distinct named diff", async () => {
    const client = new QueryClient();
    const fetcher = jest.mocked(axiosAuthorized.fetcher);
    let finish!: () => void;
    fetcher
        .mockReset()
        .mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    finish = () => resolve({ data: "fallback" });
                }),
        )
        .mockResolvedValueOnce({ data: "named" });
    const { result, rerender } = renderHook(
        ({ name }: { name?: string }) =>
            usePullRequestFiles("repo", 1, "team", name),
        {
            initialProps: { name: undefined as string | undefined },
            wrapper: ({ children }: { children: ReactNode }) => (
                <QueryClientProvider client={client}>
                    {children}
                </QueryClientProvider>
            ),
        },
    );
    rerender({ name: "late" });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(false);
    expect(result.current.isLoading).toBe(true);
    finish();
    await waitFor(() => expect(result.current.data).toEqual({ data: "named" }));
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
        "/files",
        "/files/late",
    ]);
    client.clear();
});
