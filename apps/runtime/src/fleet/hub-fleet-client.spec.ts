import { BakeFailedError, HubFleetClient } from './hub-fleet-client';

const client = (post: (url: string, body: string) => Promise<{ status: number; text: string }>) => new HubFleetClient('http://hub', post);
const msg = async (p: Promise<unknown>) => (await p.then(() => null, (e: Error) => e.message));

describe('why a template host could not be sealed', () => {
    it('is a short code naming the hub status when the hub refuses the seal', async () => {
        expect(await msg(client(async () => ({ status: 404, text: '{"code":"not_found"}' })).seal('h'))).toBe('seal_refused_404');
        expect(await msg(client(async () => ({ status: 409, text: '{"code":"claim_live"}' })).seal('h'))).toBe('seal_refused_409');
        expect(await msg(client(async () => ({ status: 409, text: '{"code":"refused","cellCode":"not_fleet"}' })).seal('h'))).toBe('seal_refused_409');
    });
    it('is seal_busy_<why> when the cell is still working (a bake in progress, a claim live): the fleet asks again later', async () => {
        expect(await msg(client(async () => ({ status: 409, text: '{"code":"refused","cellCode":"bake_running"}' })).seal('h'))).toBe('seal_busy_bake_running');
        expect(await msg(client(async () => ({ status: 409, text: '{"code":"refused","cellCode":"claim_live"}' })).seal('h'))).toBe('seal_busy_claim_live');
    });
    it('is bake_failed_<reason> when the cell refuses the seal for a bake that ended with no image, so the build says why', async () => {
        expect(await msg(client(async () => ({ status: 409, text: '{"code":"refused","cellCode":"bake_failed_timeout"}' })).seal('h'))).toBe('bake_failed_timeout');
        expect(await msg(client(async () => ({ status: 409, text: '{"code":"refused","cellCode":"bake_failed_cleanup_pending"}' })).seal('h'))).toBe('bake_failed_cleanup_pending');
        // Any other cell word starting alike is not a bake word.
        expect(await msg(client(async () => ({ status: 409, text: '{"code":"refused","cellCode":"bake_failed"}' })).seal('h'))).toBe('seal_refused_409');
    });
    it("carries the failed bake's error text the hub relays (cellDetail), and none from a hub that does not", async () => {
        const err = (text: string) => client(async () => ({ status: 409, text })).seal('h').then(() => null, (e: unknown) => e);
        const withDetail = await err('{"code":"refused","cellCode":"bake_failed_error","cellDetail":"RUN npm ci: exit status 1"}');
        expect(withDetail).toBeInstanceOf(BakeFailedError);
        expect(withDetail).toMatchObject({ message: 'bake_failed_error', detail: 'RUN npm ci: exit status 1' });
        expect(await err('{"code":"refused","cellCode":"bake_failed_error"}')).toMatchObject({ message: 'bake_failed_error', detail: undefined });
    });
    it('hands back what the cell\'s seal ack said about the baked images, and nothing from a hub or cell that does not say', async () => {
        expect(await client(async () => ({ status: 200, text: '{"cellId":"c1","bakeImagesKept":0,"bakeImagesWanted":2}' })).seal('h')).toEqual({ bakeImagesKept: 0, bakeImagesWanted: 2 });
        expect(await client(async () => ({ status: 200, text: '{"cellId":"c1"}' })).seal('h')).toEqual({});
        expect(await client(async () => ({ status: 200, text: '{"cellId":"c1","bakeImagesKept":-1,"bakeImagesWanted":"2"}' })).seal('h')).toEqual({});
    });
    it('is hub_timeout when the hub does not answer in time and hub_unreachable when it cannot be reached', async () => {
        expect(await msg(client(async () => Promise.reject(new Error('hub request timed out'))).seal('h'))).toBe('hub_timeout');
        expect(await msg(client(async () => Promise.reject(new Error('connect ECONNREFUSED 10.0.0.1:443'))).connection('h'))).toBe('hub_unreachable');
    });
    it('is a code when the connection check is refused, and the connection state when the hub answers', async () => {
        expect(await msg(client(async () => ({ status: 500, text: '' })).connection('h'))).toBe('connection_refused_500');
        expect(await client(async () => ({ status: 200, text: '{"cellId":"c1","connected":true}' })).connection('h')).toEqual({ cellId: 'c1', connected: true });
    });
});

describe('binding a warm host', () => {
    it('is true when the hub binds it, false when the hub refuses, and an error for anything else', async () => {
        const calls: Array<{ url: string; body: string }> = [];
        const answer = (status: number) => client(async (url, body) => (calls.push({ url, body }), { status, text: '{}' }));
        expect(await answer(200).bind('h-1', 'warm:o/e/0123456789ab', 'run:o/r')).toBe(true);
        expect(calls[0]).toEqual({ url: 'http://hub/internal/fleet/hosts/h-1/bind', body: JSON.stringify({ from: 'warm:o/e/0123456789ab', to: 'run:o/r' }) });
        expect(await answer(409).bind('h-1', 'a', 'b')).toBe(false);
        expect(await msg(answer(500).bind('h-1', 'a', 'b'))).toBe('hub fleet bind answered 500');
    });
});
