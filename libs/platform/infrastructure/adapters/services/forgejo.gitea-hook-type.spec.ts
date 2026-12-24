jest.mock(
    '../../../../ee/configs/environment/environment',
    () => ({ environment: {} }),
    { virtual: true },
);

const forgejoListHooks = jest.fn();
const forgejoCreateHook = jest.fn();
const forgejoDeleteHook = jest.fn();
jest.mock('@llamaduck/forgejo-ts', () => ({
    ...jest.requireActual('@llamaduck/forgejo-ts'),
    repoListHooks: (...args: unknown[]) => forgejoListHooks(...args),
    repoCreateHook: (...args: unknown[]) => forgejoCreateHook(...args),
    repoDeleteHook: (...args: unknown[]) => forgejoDeleteHook(...args),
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
    jest.spyOn(service, 'getAuthDetails').mockResolvedValue({
        host: 'https://gitea.example',
    });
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
    const originalEnv = process.env;
    beforeEach(() => {
        process.env = {
            ...originalEnv,
            CODE_MANAGEMENT_WEBHOOK_TOKEN: 'test-webhook-token',
        };
        forgejoListHooks.mockResolvedValue({
            data: [],
            response: { status: 200 },
        });
    });
    afterEach(() => {
        process.env = originalEnv;
        jest.clearAllMocks();
    });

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
            secret: expect.any(String),
        });
        expect(giteaBody.config).toEqual(
            forgejoCreateHook.mock.calls[0][0].body.config,
        );
        expect(result.configured).toEqual(['1']);
        expect(result.failed).toEqual({});
    });

    it('creates a signed Gitea replacement before deleting the existing hook', async () => {
        process.env.CODE_MANAGEMENT_WEBHOOK_SECRET_UPGRADE = 'true';
        forgejoListHooks.mockResolvedValue({
            data: [
                {
                    id: 1,
                    config: { url: URL_ },
                    events: ['push'],
                    branch_filter: 'main',
                    active: false,
                },
            ],
            response: { status: 200 },
        });
        forgejoCreateHook
            .mockResolvedValueOnce(refused('Invalid hook type: forgejo'))
            .mockResolvedValueOnce({
                data: { id: 2 },
                response: { status: 201 },
            });
        forgejoDeleteHook.mockResolvedValue({ response: { status: 204 } });

        const result = await makeService().ensureRepositoryWebhooks({
            organizationAndTeamData: orgTeam,
            repositories,
        });

        expect(createdTypes()).toEqual(['forgejo', 'gitea']);
        expect(forgejoCreateHook.mock.calls[1][0].body).toMatchObject({
            config: { secret: expect.any(String) },
            events: expect.arrayContaining(['push', 'pull_request']),
            branch_filter: 'main',
            active: false,
        });
        expect(forgejoDeleteHook).toHaveBeenCalledWith(
            expect.objectContaining({
                path: { owner: 'acme', repo: 'r1', id: 1 },
            }),
        );
        expect(forgejoCreateHook.mock.invocationCallOrder[1]).toBeLessThan(
            forgejoDeleteHook.mock.invocationCallOrder[0],
        );
        expect(result.configured).toEqual(['1']);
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
