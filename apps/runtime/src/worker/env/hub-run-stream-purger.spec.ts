import { HubNotFound, HubUnreachableError } from '../../shared/errors';
import { type HubClient, HubRunStreamPurger } from './hub-environment-runtime';

// The worker's stream leg of the org purge: one request to the hub's address, which holds the stream directory.

const hubThat = (answer: { deleted: number } | Error) => {
    const posts: Array<{ url: string; path: string }> = [];
    const hub = {
        hubBaseUrl: 'http://hub',
        post: jest.fn(async (url: string, path: string) => {
            posts.push({ url, path });
            if (answer instanceof Error) throw answer;
            return answer;
        }),
    } as unknown as HubClient;
    return { hub, posts };
};

describe('HubRunStreamPurger', () => {
    it("asks the hub, by organization, and answers how many files it removed", async () => {
        const { hub, posts } = hubThat({ deleted: 7 });
        expect(await new HubRunStreamPurger(hub).purge('org/a')).toBe(7);
        expect(posts).toEqual([{ url: 'http://hub', path: '/internal/organizations/org%2Fa/run-streams-purge' }]);
    });

    it('answers null for a hub without the route, and rejects when the hub cannot be reached', async () => {
        expect(await new HubRunStreamPurger(hubThat(new HubNotFound('hub answered 404')).hub).purge('org-a')).toBeNull();
        await expect(new HubRunStreamPurger(hubThat(new HubUnreachableError('hub unreachable: ECONNRESET')).hub).purge('org-a')).rejects.toBeInstanceOf(HubUnreachableError);
        await expect(new HubRunStreamPurger(hubThat(new Error('hub answered 500')).hub).purge('org-a')).rejects.toThrow('500');
    });
});
