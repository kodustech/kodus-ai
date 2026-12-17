import { AzureReposService } from './azureRepos.service';

/**
 * #2936: the past-reviewers list reads every repository the Azure host lists,
 * saved or not. A repository outside the saved selection is not in the
 * integration config, so `getProjectIdFromRepository` found nothing and threw
 * on `repo.project.id`; the adapter returned null and the list kept only the
 * selected repository's authors.
 */
describe('AzureReposService.getPullRequestsByRepository - project of an unsaved repository', () => {
    const organizationAndTeamData = {
        organizationId: 'org-1',
        teamId: 'team-1',
    };

    const makeService = (
        savedRepositories: unknown[],
        getPullRequestsByRepo: jest.Mock,
    ) => {
        const service = Object.create(
            AzureReposService.prototype,
        ) as AzureReposService;

        const error = jest.fn();
        Object.defineProperty(service, 'logger', {
            value: { warn: jest.fn(), error, log: jest.fn() },
        });
        Object.defineProperty(service, 'azureReposRequestHelper', {
            value: { getPullRequestsByRepo },
        });

        jest.spyOn(
            service as unknown as { getAuthDetails: () => Promise<unknown> },
            'getAuthDetails',
        ).mockResolvedValue({ orgName: 'acme', token: 'tok' });
        jest.spyOn(
            service as unknown as {
                findOneByOrganizationAndTeamDataAndConfigKey: () => Promise<unknown>;
            },
            'findOneByOrganizationAndTeamDataAndConfigKey',
        ).mockResolvedValue(savedRepositories);

        return { service, error };
    };

    it('uses the project carried by the repository instead of the saved selection', async () => {
        const getPullRequestsByRepo = jest.fn().mockResolvedValue([]);
        const { service } = makeService(
            [
                {
                    id: 'saved-repo',
                    name: 'saved-repo',
                    project: { id: 'saved-project', name: 'Saved' },
                },
            ],
            getPullRequestsByRepo,
        );

        await service.getPullRequestsByRepository({
            organizationAndTeamData,
            repository: {
                id: 'unsaved-repo',
                name: 'widget',
                project: { id: 'project-9' },
            } as never,
        });

        expect(getPullRequestsByRepo).toHaveBeenCalledWith(
            expect.objectContaining({
                projectId: 'project-9',
                repositoryId: 'unsaved-repo',
            }),
        );

        await service.getPullRequestsByRepository({
            organizationAndTeamData,
            repository: { id: 'saved-repo', name: 'saved-repo' },
        });

        expect(getPullRequestsByRepo).toHaveBeenLastCalledWith(
            expect.objectContaining({
                projectId: 'saved-project',
                repositoryId: 'saved-repo',
            }),
        );
    });

    it('reports the missing project instead of calling Azure with no project', async () => {
        const getPullRequestsByRepo = jest.fn().mockResolvedValue([]);
        const { service, error } = makeService(
            [{ id: 'saved-repo', name: 'saved-repo' }],
            getPullRequestsByRepo,
        );

        await expect(
            service.getPullRequestsByRepository({
                organizationAndTeamData,
                repository: { id: 'unsaved-repo', name: 'widget' },
            }),
        ).resolves.toBeNull();

        expect(getPullRequestsByRepo).not.toHaveBeenCalled();
        expect(error).toHaveBeenCalledWith(
            expect.objectContaining({
                metadata: expect.objectContaining({
                    repositoryId: 'unsaved-repo',
                    reason: 'missing_project',
                }),
            }),
        );
    });
});
