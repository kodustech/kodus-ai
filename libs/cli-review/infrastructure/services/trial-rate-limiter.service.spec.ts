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

    it('lets no concurrent burst past the ceiling', async () => {
        // A cache that answers with the value it held when asked, a moment
        // later, so concurrent requests read before the others write.
        const store = new Map<string, unknown>();
        const slow = {
            getFromCache: jest.fn(async (key: string) => {
                const value = store.get(key) ?? null;
                await new Promise((r) => setImmediate(r));
                return value;
            }),
            addToCache: jest.fn(async (key: string, value: unknown) => {
                store.set(key, value);
            }),
        };
        const limiter = new TrialRateLimiterService(slow as any);

        const results = await Promise.all(
            Array.from({ length: limit + 50 }, (_, i) =>
                limiter.checkRateLimit(`burst-${i}`),
            ),
        );

        expect(results.filter((r) => r.allowed)).toHaveLength(limit);
    });

    it('keeps one count when the cache fails partway through the window', async () => {
        let down = false;
        const store = new Map<string, unknown>();
        const flaky = {
            getFromCache: jest.fn(async (key: string) => {
                if (down) throw new Error('cache down');
                return store.get(key) ?? null;
            }),
            addToCache: jest.fn(async (key: string, value: unknown) => {
                store.set(key, value);
            }),
        };
        const limiter = new TrialRateLimiterService(flaky as any);

        for (let i = 0; i < limit; i++) {
            await limiter.checkRateLimit(`before-${i}`);
        }
        down = true;

        expect((await limiter.checkRateLimit('after-outage')).allowed).toBe(
            false,
        );
    });

    it('reports the reset at the end of the window that is full', async () => {
        jest.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
        try {
            const limiter = new TrialRateLimiterService(memoryCache() as any);
            for (let i = 0; i < limit; i++) {
                await limiter.checkRateLimit(`fp-${i}`);
            }

            jest.setSystemTime(new Date('2026-01-01T00:40:00Z'));
            const denied = await limiter.checkRateLimit('late');

            expect(denied.allowed).toBe(false);
            expect(denied.resetAt?.toISOString()).toBe(
                '2026-01-01T01:00:00.000Z',
            );
        } finally {
            jest.useRealTimers();
        }
    });

    it('does not spend the quota of a request the ceiling turns away', async () => {
        jest.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
        try {
            const limiter = new TrialRateLimiterService(memoryCache() as any);
            for (let i = 0; i < limit; i++) {
                await limiter.checkRateLimit(`fp-${i}`);
            }

            jest.setSystemTime(new Date('2026-01-01T00:50:00Z'));
            // The CLI sends a review and retries a 429 twice.
            for (let i = 0; i < 3; i++) {
                expect((await limiter.checkRateLimit('user')).allowed).toBe(
                    false,
                );
            }

            jest.setSystemTime(new Date('2026-01-01T01:00:01Z'));
            const status = await limiter.getRateLimitStatus('user');

            expect(status).toMatchObject({ allowed: true, remaining: 2 });
            expect((await limiter.checkRateLimit('user')).allowed).toBe(true);
        } finally {
            jest.useRealTimers();
        }
    });

    it('takes one slot when the cache write fails after the check', async () => {
        const store = new Map<string, unknown>();
        const failingWrite = {
            getFromCache: jest.fn(
                async (key: string) => store.get(key) ?? null,
            ),
            addToCache: jest.fn(async () => {
                throw new Error('cache down');
            }),
        };
        const limiter = new TrialRateLimiterService(failingWrite as any);

        for (let i = 0; i < limit; i++) {
            expect((await limiter.checkRateLimit(`fp-${i}`)).allowed).toBe(
                true,
            );
        }

        expect((await limiter.checkRateLimit('one-more')).allowed).toBe(false);
    });

    it('gives a released slot back to the next caller', async () => {
        const limiter = new TrialRateLimiterService(memoryCache() as any);
        let last: Awaited<ReturnType<typeof limiter.checkRateLimit>>;
        for (let i = 0; i < limit; i++) {
            last = await limiter.checkRateLimit(`fp-${i}`);
        }
        expect((await limiter.checkRateLimit('blocked')).allowed).toBe(false);

        limiter.releaseGlobalSlot(last!.ceilingWindow);

        expect((await limiter.checkRateLimit('next')).allowed).toBe(true);
    });

    it('reports a fingerprint as limited while the ceiling is full', async () => {
        jest.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
        try {
            const limiter = new TrialRateLimiterService(memoryCache() as any);
            for (let i = 0; i < limit; i++) {
                await limiter.checkRateLimit(`fp-${i}`);
            }

            const status = await limiter.getRateLimitStatus('fresh');

            expect(status.allowed).toBe(false);
            expect(status.remaining).toBe(2);
            expect(status.reason).toBe('capacity');
            expect(status.resetAt?.toISOString()).toBe(
                '2026-01-01T01:00:00.000Z',
            );
        } finally {
            jest.useRealTimers();
        }
    });

    it("tells the ceiling apart from the caller's own quota", async () => {
        const limiter = new TrialRateLimiterService(memoryCache() as any);
        await limiter.checkRateLimit('fp');
        await limiter.checkRateLimit('fp');

        expect((await limiter.checkRateLimit('fp')).reason).toBe('quota');
        expect((await limiter.getRateLimitStatus('fp')).reason).toBe('quota');

        for (let i = 0; i < limit; i++) {
            await limiter.checkRateLimit(`fp-${i}`);
        }
        expect((await limiter.checkRateLimit('fresh')).reason).toBe('capacity');
    });

    it('does not give a slot back to a window that did not take it', async () => {
        jest.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
        try {
            const limiter = new TrialRateLimiterService(memoryCache() as any);
            const early = await limiter.checkRateLimit('early');

            // The next window opens and fills up.
            jest.setSystemTime(new Date('2026-01-01T01:00:01Z'));
            for (let i = 0; i < limit; i++) {
                await limiter.checkRateLimit(`fp-${i}`);
            }

            // The early request ends now, with nothing reviewed.
            limiter.releaseGlobalSlot(early.ceilingWindow);

            expect(await limiter.checkRateLimit('late')).toEqual({
                allowed: false,
                remaining: 0,
                resetAt: new Date('2026-01-01T02:00:01Z'),
                reason: 'capacity',
            });
        } finally {
            jest.useRealTimers();
        }
    });

    it('ignores a release that names no window', async () => {
        const limiter = new TrialRateLimiterService(memoryCache() as any);
        for (let i = 0; i < limit; i++) {
            await limiter.checkRateLimit(`fp-${i}`);
        }

        limiter.releaseGlobalSlot(undefined);

        expect((await limiter.checkRateLimit('next')).allowed).toBe(false);
    });
});
