import { GithubService } from './github.service';

// A SHA-256 repository names its blobs and its submodules' commits with 64
// hex characters. Both used to fall out of a 40-character rule: a changed
// file was read one REST call at a time, and a submodule read as none.

const org = { organizationId: 'org-1', teamId: 'team-1' };
const SHA1 = 'a'.repeat(40);
const SHA256 = 'b'.repeat(64);

function makeService() {
    const service = Object.create(GithubService.prototype) as GithubService;
    const graphql = jest.fn(
        async (_query: string, variables: Record<string, string>) => ({
            repository: Object.fromEntries(
                Object.keys(variables)
                    .filter((key) => key.startsWith('sha'))
                    .map((key) => [
                        key.replace('sha', 'f'),
                        { isBinary: false, text: `text of ${variables[key]}` },
                    ]),
            ),
        }),
    );
    const getContent = jest.fn();
    const rest = jest.fn();
    const overrides: Record<string, unknown> = {
        logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
        cacheService: {
            getFromCache: jest.fn().mockResolvedValue(null),
            addToCache: jest.fn().mockResolvedValue(undefined),
        },
        getGithubAuthDetails: jest.fn().mockResolvedValue({ org: 'acme' }),
        ownerOf: () => 'acme',
        ownerFor: async () => 'acme',
        instanceGraphQL: async () => graphql,
        instanceOctokit: async () => ({ rest: { repos: { getContent } } }),
        getRepositoryContentFile: rest,
    };
    for (const [key, value] of Object.entries(overrides))
        Object.defineProperty(service, key, { value, writable: true });
    return { service, graphql, getContent, rest };
}

describe('GithubService with the objects of a SHA-256 repository', () => {
    it('reads the changed files of either format in one GraphQL batch', async () => {
        const t = makeService();

        const files = await t.service.getRepositoryContentBatch({
            organizationAndTeamData: org,
            repository: { id: '1', name: 'shop' },
            files: [
                { filename: 'a.ts', sha: SHA1 },
                { filename: 'b.ts', sha: SHA256 },
            ],
        });

        expect(t.graphql).toHaveBeenCalledTimes(1);
        expect(t.graphql.mock.calls[0][1]).toMatchObject({
            sha0: SHA1,
            sha1: SHA256,
        });
        expect(files.get('b.ts')?.data?.content).toBe(`text of ${SHA256}`);
        expect(t.rest).not.toHaveBeenCalled();
    });

    it('reads the 64-character commit a submodule pins', async () => {
        const t = makeService();
        t.getContent.mockResolvedValue({
            data: { type: 'submodule', sha: SHA256 },
        });

        await expect(
            t.service.getSubmoduleAtRef({
                organizationAndTeamData: org,
                repository: { id: '1', name: 'shop' },
                path: 'packages/commons',
                ref: SHA256,
            }),
        ).resolves.toEqual({ sha: SHA256 });
    });
});
