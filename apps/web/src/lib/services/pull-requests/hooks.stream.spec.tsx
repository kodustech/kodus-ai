/** @jest-environment jsdom */
import type { ReactNode } from "react";
import { fetchEventSource } from "@microsoft/fetch-event-source";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";

import { usePullRequestExecutionSSE } from "./hooks";

jest.mock("@microsoft/fetch-event-source", () => ({
    fetchEventSource: jest.fn(async () => {}),
    EventStreamContentType: "text/event-stream",
}));
jest.mock("./fetch", () => ({
    PULL_REQUEST_SSE: { EXECUTION_EVENTS: "/stream" },
}));

it("backs off the Reviews stream, respects rate limits and stops on auth failures", async () => {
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
    await onopen!(reply(200, { "content-type": "text/event-stream" }));
    expect(onerror!(new Error())).toBe(1000);
    await expect(
        onopen!(reply(401)).catch((error) => onerror!(error)),
    ).rejects.toThrow();
});
