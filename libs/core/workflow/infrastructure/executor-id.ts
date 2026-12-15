import * as os from 'node:os';

type FetchLike = (
    url: string,
    init?: { signal?: AbortSignal },
) => Promise<{ ok: boolean; json: () => Promise<unknown> }>;

let cached: Promise<string> | undefined;

/**
 * Who runs a workflow job attempt. On ECS it is the task ARN, which the
 * deletion runner can ask ECS about (a STOPPED task can no longer write);
 * elsewhere `host:pid`. Resolved once per process.
 */
export function resolveExecutorId(
    fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike,
): Promise<string> {
    cached ??= lookup(fetchImpl);
    return cached;
}

async function lookup(fetchImpl: FetchLike): Promise<string> {
    const fallback = `${os.hostname()}:${process.pid}`;
    const base = process.env.ECS_CONTAINER_METADATA_URI_V4;
    if (!base) return fallback;
    try {
        const res = await fetchImpl(`${base}/task`, {
            signal: AbortSignal.timeout(2_000),
        });
        if (!res.ok) return fallback;
        const body = (await res.json()) as { TaskARN?: unknown };
        return typeof body?.TaskARN === 'string' && body.TaskARN
            ? body.TaskARN
            : fallback;
    } catch {
        return fallback;
    }
}

export function resetExecutorIdForTests(): void {
    cached = undefined;
}
