import { describe, expect, it, vi } from 'vitest';
import { RealIssuesApi } from '../issues.api.js';

const repos = (from: number, n: number) =>
    Array.from({ length: n }, (_, i) => ({ id: String(from + i) }));

describe('RealIssuesApi checks', () => {
    it('reads every page, not only the first', async () => {
        const requester = vi.fn(async (path: string) => {
            const offset = Number(
                new URLSearchParams(path.split('?')[1]).get('offset'),
            );
            return {
                repositories: repos(offset, Math.min(50, 70 - offset)),
                total: 70,
            };
        });
        const all = await new RealIssuesApi(requester as any).repositoryChecks(
            'tok',
            {},
        );
        expect(all).toHaveLength(70);
        expect(requester).toHaveBeenCalledTimes(2);
    });

    it('reads every repository once when pages leave some out', async () => {
        const hidden = new Set([
            3,
            ...Array.from({ length: 50 }, (_, i) => 50 + i),
        ]);
        const requester = vi.fn(async (url: string) => {
            const offset = Number(
                new URL('http://x' + url).searchParams.get('offset'),
            );
            return {
                repositories: repos(offset, Math.min(50, 120 - offset)).filter(
                    (_, i) => !hidden.has(offset + i),
                ),
                total: 120,
            };
        });
        const all = await new RealIssuesApi(requester as any).repositoryChecks(
            'tok',
            {},
        );
        expect(all).toHaveLength(69);
        expect(new Set(all.map((r: any) => r.id)).size).toBe(69);
        expect(requester).toHaveBeenCalledTimes(3);
    });

    it('reads the plain list an older API answers', async () => {
        const requester = vi.fn().mockResolvedValue(repos(0, 60));
        const all = await new RealIssuesApi(requester as any).repositoryChecks(
            'tok',
            {},
        );
        expect(all).toHaveLength(60);
        expect(requester).toHaveBeenCalledTimes(1);
    });
});
