import { PublicPrFetchError } from '@libs/cli-review/infrastructure/services/github-public-pr.service';
import { TrialRateLimiterService } from '@libs/cli-review/infrastructure/services/trial-rate-limiter.service';

import { PublicPrReviewUseCase } from '../public-pr-review.use-case';

function memoryCache() {
    const store = new Map<string, unknown>();
    return {
        getFromCache: jest.fn(async (key: string) => store.get(key) ?? null),
        addToCache: jest.fn(async (key: string, value: unknown) => {
            store.set(key, value);
        }),
    };
}

describe('PublicPrReviewUseCase and the anonymous review ceiling', () => {
    function build(fetch: jest.Mock) {
        const limiter = new TrialRateLimiterService(memoryCache() as any);
        const useCase = new PublicPrReviewUseCase(
            limiter,
            { fetch } as any,
            { execute: jest.fn() } as any,
            { generate: jest.fn() } as any,
            { generate: jest.fn() } as any,
        );
        return { limiter, useCase };
    }

    it('lets requests that end before any cost leave the ceiling free', async () => {
        const fetch = jest.fn(async () => {
            throw new PublicPrFetchError('bad url', 'invalid_url');
        });
        const { limiter, useCase } = build(fetch);

        for (let i = 0; i < TrialRateLimiterService.GLOBAL_LIMIT + 5; i++) {
            const result = await useCase.execute({
                prUrl: 'x',
                fingerprint: `fp-${i}`,
            });
            expect(result).toMatchObject({ ok: false, code: 'invalid_url' });
        }

        expect((await limiter.checkRateLimit('real-user')).allowed).toBe(true);
    });

    it('gives the slot back when the fetch fails unexpectedly', async () => {
        const fetch = jest.fn(async () => {
            throw new Error('socket hang up');
        });
        const { limiter, useCase } = build(fetch);

        for (let i = 0; i < TrialRateLimiterService.GLOBAL_LIMIT; i++) {
            await expect(
                useCase.execute({ prUrl: 'x', fingerprint: `fp-${i}` }),
            ).rejects.toThrow('socket hang up');
        }

        expect((await limiter.checkRateLimit('real-user')).allowed).toBe(true);
    });

    it('says a refusal is shared capacity when the ceiling is full', async () => {
        const { limiter, useCase } = build(jest.fn());

        for (let i = 0; i < TrialRateLimiterService.GLOBAL_LIMIT; i++) {
            expect((await limiter.checkRateLimit(`fp-${i}`)).allowed).toBe(
                true,
            );
        }

        const result = await useCase.execute({
            prUrl: 'x',
            fingerprint: 'fresh',
        });

        expect(result).toMatchObject({
            ok: false,
            code: 'rate_limited',
            statusCode: 429,
            rateLimit: { remaining: 0, limit: 2, reason: 'capacity' },
        });
    });

    it("says a refusal is the device's quota once it used its reviews", async () => {
        const { limiter, useCase } = build(jest.fn());

        await limiter.checkRateLimit('same');
        await limiter.checkRateLimit('same');

        const result = await useCase.execute({
            prUrl: 'x',
            fingerprint: 'same',
        });

        expect(result).toMatchObject({
            ok: false,
            code: 'rate_limited',
            rateLimit: { remaining: 0, limit: 2, reason: 'quota' },
        });
    });
});
