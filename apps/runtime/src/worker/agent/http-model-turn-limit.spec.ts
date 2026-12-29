import { pastRequestLimit, retryAfterMs } from './http-model-turn';

describe('a call the request limit refused', () => {
    const refused = (after?: string) => new Response('slow down', { status: 429, headers: { 'content-type': 'text/plain', ...(after ? { 'retry-after': after } : {}) } });

    it.each([
        ['nothing', undefined, 0],
        ['zero', '0', 0],
        ['seconds', '7', 7_000],
        ['more than we follow', '86400', 60_000],
        ['a date gone by', 'Wed, 21 Oct 2015 07:28:00 GMT', 0],
        ['something unreadable', 'soon', 0],
    ])('reads how long it asks to wait: %s', (_what, after, ms) => {
        expect(retryAfterMs(refused(after))).toBe(ms);
    });

    it('waits what it asks when that is longer than our own wait', async () => {
        const answers = [refused('1'), new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })];
        const at = performance.now();
        const response = await pastRequestLimit(async () => answers.shift()!, undefined, [1]);
        expect(response.status).toBe(200);
        expect(performance.now() - at).toBeGreaterThanOrEqual(990);
    });
});
