import type { HostImagePort } from '@libs/runtime/fleet/host-provider';

/** How long a cell base's revision is reused: a base is rebuilt rarely, and a Run with no template asks it each time. */
export const BASE_REVISION_TTL_MS = 60_000;

/**
 * The provider's revision of a cell base template, read at most once per `ttlMs` per base (a read that fails is not kept,
 * so the next ask reads again). Null without an image port or for a base the provider does not list.
 */
export function baseRevisionCache(images: Pick<HostImagePort, 'get'> | undefined, ttlMs: number, now: () => number = Date.now) {
    const kept = new Map<string, { at: number; revision: Promise<string | null> }>();
    return (cellBase: string): Promise<string | null> => {
        if (!images) return Promise.resolve(null);
        const hit = kept.get(cellBase);
        if (hit && now() - hit.at < ttlMs) return hit.revision;
        const revision = images.get(cellBase).then((t) => t?.revision ?? null);
        kept.set(cellBase, { at: now(), revision });
        revision.catch(() => kept.delete(cellBase));
        return revision;
    };
}
