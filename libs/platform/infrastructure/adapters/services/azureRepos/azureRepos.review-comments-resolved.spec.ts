import { AzureReposService } from './azureRepos.service';

jest.mock('@libs/mcp-server/services/mcp-manager.service', () => ({
    MCPManagerService: jest.fn(),
}));

const params = {
    organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' },
    repository: { id: 'repo-1', name: 'api' },
    prNumber: 7,
};

const serviceWith = (threads: unknown[]) => {
    const service = Object.create(
        AzureReposService.prototype,
    ) as AzureReposService;
    Object.assign(service, {
        logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
        getAuthDetails: jest
            .fn()
            .mockResolvedValue({ orgName: 'o', token: 't' }),
        getProjectIdFromRepository: jest.fn().mockResolvedValue('p'),
        azureReposRequestHelper: {
            getPullRequestComments: jest.fn().mockResolvedValue(threads),
        },
    });
    return service;
};

describe('AzureReposService.getPullRequestReviewComments thread status', () => {
    // A person closes a finding in Azure's own words: fixed, closed, won't fix
    // or by design. Only an active or pending thread is still open.
    it.each([
        ['fixed', true],
        ['closed', true],
        ['wontFix', true],
        ['byDesign', true],
        ['active', false],
        ['pending', false],
        [undefined, false],
    ])('reads a %s thread as resolved: %s', async (status, resolved) => {
        const service = serviceWith([
            {
                id: 100,
                status,
                comments: [{ id: 1, content: 'Kody finding' }],
            },
        ]);

        const [comment] = await service.getPullRequestReviewComments(params);

        expect(comment).toMatchObject({
            threadId: '100',
            isResolved: resolved,
        });
    });
});
