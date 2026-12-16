import { CreateAuthIntegrationStatus } from '@libs/core/domain/enums/create-auth-integration-status.enum';
import { AuthMode } from '@libs/platform/domain/platformIntegrations/enums/codeManagement/authMode.enum';
import { GithubService } from './github.service';

/**
 * #2912: a token connection used to list its repositories with `listForOrg`,
 * which returns the organization's own repositories only. A repository where
 * the token's user is only a collaborator was missing from the picker.
 */
describe('GitHub token connections list every repository the token can read', () => {
    const orgTeam = { organizationId: 'org-1', teamId: 'team-1' };
    const acme = { login: 'acme', type: 'Organization', avatar_url: '' };
    const other = { login: 'other', type: 'Organization', avatar_url: '' };

    const repo = (owner: typeof acme, name: string, id: number) => ({
        id,
        name,
        full_name: `${owner.login}/${name}`,
        html_url: `https://github.com/${owner.login}/${name}`,
        owner,
        default_branch: 'main',
        private: true,
        updated_at: '2026-12-01T00:00:00.000Z',
    });

    const tokenAuthDetails = {
        authMode: AuthMode.TOKEN,
        accountType: 'organization',
        org: 'acme',
        authToken: 'encrypted-token',
    };

    const makeService = (
        authDetails: Record<string, unknown>,
        listings: { orgRepos: any[]; accessibleRepos: any[] },
    ) => {
        const service: any = Object.create(GithubService.prototype);
        Object.defineProperty(service, 'logger', {
            value: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
        });

        const listForOrg = jest.fn();
        const listForAuthenticatedUser = jest.fn();
        const paginate = jest.fn(async (endpoint: unknown) => {
            if (endpoint === listForAuthenticatedUser) {
                return listings.accessibleRepos;
            }
            if (endpoint === listForOrg) {
                return listings.orgRepos;
            }
            throw new Error('unexpected listing endpoint');
        });

        service.getGithubAuthDetails = jest.fn().mockResolvedValue(authDetails);
        service.instanceOctokit = jest.fn().mockResolvedValue({
            paginate,
            rest: {
                repos: { listForOrg, listForAuthenticatedUser },
            },
        });
        service.integrationService = {
            findOne: jest.fn().mockResolvedValue({ uuid: 'int-1' }),
        };
        service.integrationConfigService = {
            findOne: jest.fn().mockResolvedValue(null),
        };

        return {
            service,
            listForOrg,
            listForAuthenticatedUser,
            paginate,
        };
    };

    it('includes a collaborator repository outside the connected organization in the picker', async () => {
        const orgRepo = repo(acme, 'api', 11);
        const collaboratorRepo = repo(other, 'shared-lib', 22);
        const { service } = makeService(tokenAuthDetails, {
            orgRepos: [orgRepo],
            accessibleRepos: [orgRepo, collaboratorRepo],
        });

        const result = await service.getRepositories({
            organizationAndTeamData: orgTeam,
        });

        expect(result.map((repository: any) => repository.name)).toEqual([
            'api',
            'shared-lib',
        ]);
    });

    it('marks as selected the configured repository with the same id, not a same-named one', async () => {
        const orgRepo = repo(acme, 'api', 11);
        const otherRepo = repo(other, 'api', 22);
        const { service } = makeService(tokenAuthDetails, {
            orgRepos: [orgRepo],
            accessibleRepos: [orgRepo, otherRepo],
        });
        service.integrationConfigService.findOne.mockResolvedValue({
            configValue: [{ id: '11', name: 'api' }],
        });

        const result = await service.getRepositories({
            organizationAndTeamData: orgTeam,
        });

        expect(
            result.map((repository: any) => [
                repository.full_name,
                repository.selected,
            ]),
        ).toEqual([
            ['acme/api', true],
            ['other/api', false],
        ]);
    });

    it('accepts a token connection whose repositories are all collaborator repositories', async () => {
        const collaboratorRepo = repo(other, 'shared-lib', 22);
        const { service } = makeService(tokenAuthDetails, {
            orgRepos: [],
            accessibleRepos: [collaboratorRepo],
        });

        const result = await service.checkRepositoryPermissions({
            organizationAndTeamData: orgTeam,
            org: 'acme',
            authDetails: tokenAuthDetails,
        });

        expect(result).toEqual({
            success: true,
            status: CreateAuthIntegrationStatus.SUCCESS,
        });
    });
});
