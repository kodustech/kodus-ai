export const FETCH_IMPL = Symbol.for('DataDeletionFetch');

export type FetchLike = (
    url: string,
    init?: {
        method?: string;
        headers?: Record<string, string>;
        body?: string;
        signal?: AbortSignal;
    },
) => Promise<{
    ok: boolean;
    status: number;
    json: () => Promise<any>;
    text: () => Promise<string>;
}>;

export const defaultFetch: FetchLike = (url, init) =>
    globalThis.fetch(url, {
        ...init,
        signal: init?.signal ?? AbortSignal.timeout(30_000),
    }) as unknown as ReturnType<FetchLike>;

export async function ensureOk(
    response: Awaited<ReturnType<FetchLike>>,
    what: string,
): Promise<void> {
    if (response.ok) return;
    const body = await response.text().catch(() => '');
    throw new Error(
        `${what} failed with ${response.status}: ${body.slice(0, 200)}`,
    );
}
