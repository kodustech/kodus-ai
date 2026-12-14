import { TrialRateLimiterService } from './trial-rate-limiter.service';

function memoryCache() {
    const store = new Map<string, unknown>();
    return {
        getFromCache: jest.fn(async (key: string) => store.get(key) ?? null),
        addToCache: jest.fn(async (key: string, value: unknown) => {
            store.set(key, value);
        }),
    };
}

describe('TrialRateLimiterService', () => {
    const limit = TrialRateLimiterService.GLOBAL_LIMIT;

    it('keeps the per-fingerprint quota', async () => {
        const limiter = new TrialRateLimiterService(memoryCache() as any);

        const results = [];
        for (let i = 0; i < 3; i++) {
            results.push((await limiter.checkRateLimit('fp')).allowed);
        }

        expect(results).toEqual([true, true, false]);
    });

    it('stops anonymous reviews once the shared ceiling is spent, whatever the fingerprint', async () => {
        const limiter = new TrialRateLimiterService(memoryCache() as any);

        for (let i = 0; i < limit; i++) {
            expect((await limiter.checkRateLimit(`fp-${i}`)).allowed).toBe(
                true,
            );
        }
        const next = await limiter.checkRateLimit('fp-fresh');

        expect(next.allowed).toBe(false);
        expect(next.remaining).toBe(0);
    });

    it('opens the ceiling again in the next window', async () => {
        jest.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
        try {
            const limiter = new TrialRateLimiterService(memoryCache() as any);
            for (let i = 0; i < limit; i++) {
                await limiter.checkRateLimit(`fp-${i}`);
            }
            expect((await limiter.checkRateLimit('late')).allowed).toBe(false);

            jest.setSystemTime(new Date('2026-01-01T01:00:01Z'));

            expect((await limiter.checkRateLimit('next-hour')).allowed).toBe(
                true,
            );
        } finally {
            jest.useRealTimers();
        }
    });

    it('holds the ceiling when the cache is down', async () => {
        const broken = {
            getFromCache: jest.fn(async () => {
                throw new Error('cache down');
            }),
            addToCache: jest.fn(),
        };
        const limiter = new TrialRateLimiterService(broken as any);

        for (let i = 0; i < limit; i++) {
            expect((await limiter.checkRateLimit(`fp-${i}`)).allowed).toBe(
                true,
            );
        }

        expect((await limiter.checkRateLimit('fp-fresh')).allowed).toBe(false);
    });
});
