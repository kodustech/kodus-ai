import { PullRequestState } from '@libs/core/domain/enums/pullRequestState.enum';

import { GetPRsUseCase } from './get-prs.use-case';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        error: jest.fn(),
        warn: jest.fn(),
    }),
}));

const pr = (number: number, repository: { id: string; name: string }) => ({
    id: `pr-${repository.id}-${number}`,
    number,
    title: `PR ${number}`,
    prURL: `https://host.example.test/${repository.name}/pull/${number}`,
    repositoryData: repository,
});

describe('GetPRsUseCase', () => {
    const organizationId = 'org-1';
    const teamId = 'team-1';
    const github = { id: '101', name: 'api' };
    const gitlab = { id: '202', name: 'web' };

    let codeManagementService: { getPullRequests: jest.Mock };
    let integrationConfigService: { findIntegrationConfigFormatted: jest.Mock };
    let integrationService: { find: jest.Mock };
    let useCase: GetPRsUseCase;

    beforeEach(() => {
        codeManagementService = {
            getPullRequests: jest.fn(async ({ organizationAndTeamData }) => {
                if (organizationAndTeamData.integrationId === 'gh-conn') {
                    return [pr(1, github)];
                }
                if (organizationAndTeamData.integrationId === 'gl-conn') {
                    return [pr(7, gitlab)];
                }
                // Several connections and none named: the router can't pick.
                return [];
            }),
        };
        integrationConfigService = {
            findIntegrationConfigFormatted: jest
                .fn()
                .mockResolvedValue([github, gitlab]),
        };
        integrationService = {
            find: jest
                .fn()
                .mockResolvedValue([{ uuid: 'gh-conn' }, { uuid: 'gl-conn' }]),
        };
        useCase = new GetPRsUseCase(
            codeManagementService as any,
            integrationConfigService as any,
            { user: { organization: { uuid: organizationId } } } as any,
            integrationService as any,
        );
    });

    it("lists every Git connection's pull requests when no repository is named", async () => {
        const result = await useCase.execute({ teamId });

        expect(result.map((item) => item.pull_number).sort()).toEqual([1, 7]);
        expect(integrationService.find).toHaveBeenCalledWith(
            expect.objectContaining({
                organization: { uuid: organizationId },
                team: { uuid: teamId },
                status: true,
            }),
        );
    });

    it("keeps the other connections' pull requests when one connection fails", async () => {
        codeManagementService.getPullRequests.mockImplementation(
            async ({ organizationAndTeamData }) => {
                if (organizationAndTeamData.integrationId === 'gl-conn') {
                    throw new Error('gitlab is down');
                }
                return [pr(1, github)];
            },
        );

        const result = await useCase.execute({ teamId });

        expect(result.map((item) => item.pull_number)).toEqual([1]);
    });

    it('caps each repository on its own when two connections list repositories of one name', async () => {
        const orgA = { id: '301', name: 'api' };
        const orgB = { id: '302', name: 'api' };
        const many = (repository: { id: string; name: string }) =>
            Array.from({ length: 20 }, (_, i) => pr(i + 1, repository));
        codeManagementService.getPullRequests.mockImplementation(
            async ({ organizationAndTeamData }) =>
                organizationAndTeamData.integrationId === 'gh-conn'
                    ? many(orgA)
                    : many(orgB),
        );

        const result = await useCase.execute({ teamId });

        expect(result).toHaveLength(40);
    });

    it('reads a named repository through the connection that lists it', async () => {
        codeManagementService.getPullRequests.mockResolvedValue([
            pr(7, gitlab),
        ]);

        const result = await useCase.execute({
            teamId,
            repositoryId: gitlab.id,
        });

        expect(result.map((item) => item.pull_number)).toEqual([7]);
        expect(codeManagementService.getPullRequests).toHaveBeenCalledTimes(1);
        expect(
            codeManagementService.getPullRequests.mock.calls[0][0],
        ).toMatchObject({
            organizationAndTeamData: { organizationId, teamId },
            repository: gitlab,
        });
        expect(integrationService.find).not.toHaveBeenCalled();
    });

    it('says the state of each pull request and asks only for the one wanted', async () => {
        codeManagementService.getPullRequests.mockResolvedValue([
            { ...pr(7, gitlab), state: PullRequestState.OPENED },
        ]);

        const result = await useCase.execute({
            teamId,
            repositoryId: gitlab.id,
            state: PullRequestState.OPENED,
        });

        expect(result).toEqual([
            expect.objectContaining({ pull_number: 7, state: 'open' }),
        ]);
        expect(
            codeManagementService.getPullRequests.mock.calls[0][0].filters,
        ).toMatchObject({ state: 'open' });
    });
});
