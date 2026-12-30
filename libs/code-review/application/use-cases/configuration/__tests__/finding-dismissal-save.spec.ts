/**
 * #2952: who may dismiss Kody's findings is saved for the workspace or a
 * repository, never a directory, and team entries only where the provider
 * can say who is in a team.
 */
import { BadRequestException } from '@nestjs/common';

import { IntegrationCategory } from '@libs/core/domain/enums/integration-category.enum';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { resolveReviewSettings } from '@libs/code-review/domain/approval/migrate-review-settings';
import { getDefaultKodusConfigFile } from '@libs/common/utils/validateCodeReviewConfigFile';
import { IntegrationService } from '@libs/integrations/infrastructure/adapters/services/integration.service';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';

import { UpdateOrCreateCodeReviewParameterUseCase } from '../update-or-create-code-review-parameter-use-case';

const connection = (uuid: string, platform: PlatformType) => ({
    uuid,
    platform,
    integrationCategory: IntegrationCategory.CODE_MANAGEMENT,
    status: true,
});

/** Which connection lists which repository id. */
type Listings = Record<string, string[]>;

function setup(
    connections: ReturnType<typeof connection>[],
    listings: Listings = {},
) {
    const stored: any = {
        id: 'global',
        name: 'Global',
        isSelected: true,
        configs: {},
        repositories: [
            {
                id: 'gh-repo',
                name: 'api',
                isSelected: true,
                configs: {},
                directories: [],
            },
            {
                id: 'gl-repo',
                name: 'web',
                isSelected: true,
                configs: {},
                directories: [],
            },
        ],
    };
    const save = jest.fn().mockImplementation(async (_key, value) => {
        Object.assign(stored, structuredClone(value));
        return true;
    });
    const integrationService = new IntegrationService(
        {
            find: async () => connections,
            findOne: async ({ uuid }) =>
                connections.find((c) => c.uuid === uuid),
        } as any,
        {
            findRepositoryListings: async ({ integrationIds, repository }) =>
                integrationIds.flatMap((integrationId: string) =>
                    (listings[integrationId] ?? [])
                        .filter((id) => id === String(repository.id))
                        .map((id) => ({ integrationId, repository: { id } })),
                ),
        } as any,
    );
    const codeManagement = new CodeManagementService(
        integrationService,
        {} as any,
    );
    const getTypeIntegration = jest.spyOn(codeManagement, 'getTypeIntegration');
    const useCase = new UpdateOrCreateCodeReviewParameterUseCase(
        { findByKey: async () => ({ configValue: stored }) } as any,
        { execute: save } as any,
        {
            findIntegrationConfigFormatted: async () =>
                stored.repositories.map(({ id, name }) => ({
                    id,
                    name,
                    directories: [],
                })),
        } as any,
        { emit: jest.fn() } as any,
        { ensure: jest.fn().mockResolvedValue(undefined) } as any,
        { detectAndSaveReferences: jest.fn() } as any,
        { buildConfigKey: () => 'key' } as any,
        {
            getCentralizedRepositoryIfEnabled: async () => null,
            getScopedKodusConfigFileContent: async () => null,
        } as any,
        { find: async () => [] } as any,
        { getBYOKConfig: jest.fn(), getSubscriptionStatus: jest.fn() } as any,
        { execute: jest.fn() } as any,
        {
            validateOrganizationLicense: async () => ({
                valid: true,
                subscriptionStatus: 'active',
                planType: 'teams_byok',
            }),
        } as any,
        { codeReviewSettingsUpdated: jest.fn() } as any,
        codeManagement,
    );
    const run = (
        findingDismissal: unknown,
        scope: { repositoryId?: string; directoryPath?: string } = {},
    ) =>
        useCase.execute({
            ...scope,
            organizationAndTeamData: { organizationId: 'org', teamId: 'team' },
            configValue: { findingDismissal },
            actor: { source: 'web', userId: 'user' },
            requestUser: { uuid: 'user' },
        } as any);
    return { run, save, stored, getTypeIntegration };
}

const expectRefused = async (save: Promise<unknown>, message: string) => {
    const error = await save.then(
        () => undefined,
        (e) => e,
    );
    expect(error).toBeInstanceOf(BadRequestException);
    expect(error.message).toBe(message);
};

const NO_TEAMS =
    'Team entries are unavailable on this provider. List people instead.';
const NO_PROVIDER = 'Connect a code provider before listing teams.';

describe('who may dismiss Kody findings, on save (#2952)', () => {
    it('saves a list of people for the workspace without asking for a provider', async () => {
        const { run, save, stored, getTypeIntegration } = setup([]);
        await run({ users: ['42', '{ab-cd}'], teams: [] });
        expect(save).toHaveBeenCalledTimes(1);
        expect(getTypeIntegration).not.toHaveBeenCalled();
        expect(
            resolveReviewSettings(getDefaultKodusConfigFile(), stored.configs)
                .findingDismissal,
        ).toEqual({ users: ['42', '{ab-cd}'], teams: [] });
    });

    it('saves teams at a repository on GitHub', async () => {
        const { run, save, stored } = setup(
            [connection('gh', PlatformType.GITHUB)],
            { gh: ['gh-repo'] },
        );
        await run({ users: [], teams: ['leads'] }, { repositoryId: 'gh-repo' });
        expect(save).toHaveBeenCalledTimes(1);
        expect(
            resolveReviewSettings(
                getDefaultKodusConfigFile(),
                stored.configs,
                stored.repositories.find((r) => r.id === 'gh-repo').configs,
            ).findingDismissal,
        ).toEqual({ users: [], teams: ['leads'] });
    });

    it.each([PlatformType.BITBUCKET, PlatformType.FORGEJO])(
        'refuses teams on %s, which cannot say who is in one',
        async (platform) => {
            const { run, save } = setup([connection('c', platform)]);
            await expectRefused(run({ teams: ['leads'] }), NO_TEAMS);
            expect(save).not.toHaveBeenCalled();
        },
    );

    it('refuses teams without a connected provider', async () => {
        const { run, save } = setup([]);
        await expectRefused(run({ teams: ['leads'] }), NO_PROVIDER);
        expect(save).not.toHaveBeenCalled();
    });

    it('refuses a directory: the list holds for the whole repository', async () => {
        const { run, save } = setup([connection('gh', PlatformType.GITHUB)]);
        await expectRefused(
            run(
                { users: ['42'] },
                { repositoryId: 'gh-repo', directoryPath: 'src/api' },
            ),
            'Who can dismiss findings is set for the workspace or a repository, not a directory.',
        );
        expect(save).not.toHaveBeenCalled();
    });

    it('refuses an invalid list', async () => {
        const { run, save } = setup([]);
        await expectRefused(
            run({ users: [''] }),
            'The list of who can dismiss findings is invalid.',
        );
        expect(save).not.toHaveBeenCalled();
    });
});
