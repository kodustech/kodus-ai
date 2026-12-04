jest.mock(
    '../../../../ee/configs/environment/environment',
    () => ({ environment: {} }),
    { virtual: true },
);

const forgejoListHooks = jest.fn();
const forgejoCreateHook = jest.fn();
jest.mock('@llamaduck/forgejo-ts', () => ({
    ...jest.requireActual('@llamaduck/forgejo-ts'),
    repoListHooks: (...args: unknown[]) => forgejoListHooks(...args),
    repoCreateHook: (...args: unknown[]) => forgejoCreateHook(...args),
}));

import { ForgejoService } from './forgejo.service';

/**
 * Gitea has no `forgejo` hook type: it answers 422 "Invalid hook type", and
 * takes the same hook as `gitea`, which both servers deliver the same way.
 */

const URL_ = 'https://kodus.example/forgejo/webhook';
const orgTeam = { organizationId: 'org-1', teamId: 'team-1' };
const repositories = [{ id: '1', name: 'acme/r1' }] as any;

const makeService = () => {
    const service = Object.create(ForgejoService.prototype);
    Object.defineProperty(service, 'logger', {
        value: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    });
    Object.defineProperty(service, 'configService', {
        value: { get: () => URL_ },
    });
    jest.spyOn(service, 'getAuthDetails').mockResolvedValue({});
    jest.spyOn(service, 'createForgejoClient').mockReturnValue({});
    return service as ForgejoService;
};

const refused = (message: string) => ({
    error: { message },
    response: { status: 422, headers: new Headers() },
});

const createdTypes = () =>
    forgejoCreateHook.mock.calls.map(([{ body }]) => body.type);

describe('ForgejoService.ensureRepositoryWebhooks hook type', () => {
    beforeEach(() => {
        forgejoListHooks.mockResolvedValue({
            data: [],
            response: { status: 200 },
        });
    });
    afterEach(() => jest.clearAllMocks());

    it('creates a forgejo hook on Forgejo', async () => {
        forgejoCreateHook.mockResolvedValue({
            data: { id: 2 },
            response: { status: 201 },
        });

        const result = await makeService().ensureRepositoryWebhooks({
            organizationAndTeamData: orgTeam,
            repositories,
        });

        expect(createdTypes()).toEqual(['forgejo']);
        expect(result.configured).toEqual(['1']);
    });

    it('creates a gitea hook when Gitea refuses the forgejo type', async () => {
        forgejoCreateHook.mockImplementation(async ({ body }) =>
            body.type === 'forgejo'
                ? refused('Invalid hook type: forgejo')
                : { data: { id: 2 }, response: { status: 201 } },
        );

        const result = await makeService().ensureRepositoryWebhooks({
            organizationAndTeamData: orgTeam,
            repositories,
        });

        expect(createdTypes()).toEqual(['forgejo', 'gitea']);
        const giteaBody = forgejoCreateHook.mock.calls[1][0].body;
        expect(giteaBody.config).toEqual({
            url: URL_,
            content_type: 'json',
        });
        expect(result.configured).toEqual(['1']);
        expect(result.failed).toEqual({});
    });

    it('does not retry a 422 for another reason', async () => {
        forgejoCreateHook.mockResolvedValue(refused('Invalid url'));

        const result = await makeService().ensureRepositoryWebhooks({
            organizationAndTeamData: orgTeam,
            repositories,
        });

        expect(createdTypes()).toEqual(['forgejo']);
        expect(Object.keys(result.failed)).toEqual(['1']);
    });
});
