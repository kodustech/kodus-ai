/**
 * #3098: valid approval policies with label or author team conditions were
 * refused with "Connect a code provider" on connected repositories. These
 * save through the use case with the real CodeManagementService and
 * IntegrationService, so the provider is resolved the way the API does it.
 */
import { BadRequestException } from '@nestjs/common';

import { IntegrationCategory } from '@libs/core/domain/enums/integration-category.enum';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { resolveReviewSettings } from '@libs/code-review/domain/approval/migrate-review-settings';
import { getDefaultKodusConfigFile } from '@libs/common/utils/validateCodeReviewConfigFile';
import { IntegrationService } from '@libs/integrations/infrastructure/adapters/services/integration.service';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';

import { GetCodeReviewParameterUseCase } from '../get-code-review-parameter.use-case';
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
    const run = (approvalPolicies: unknown, repositoryId?: string) =>
        useCase.execute({
            ...(repositoryId ? { repositoryId } : {}),
            organizationAndTeamData: { organizationId: 'org', teamId: 'team' },
            configValue: { approvalPolicies },
            actor: { source: 'web', userId: 'user' },
            requestUser: { uuid: 'user' },
        } as any);
    const reload = async () => {
        const get = new GetCodeReviewParameterUseCase(
            {
                findByKey: async () => ({
                    toObject: () => ({
                        configValue: structuredClone(stored),
                        createdAt: new Date('2026-01-01'),
                    }),
                }),
            } as any,
            {} as any,
            {} as any,
            {
                buildConfigKey: () => 'key',
                getReference: async () => null,
                getMultipleReferences: async () => new Map(),
            } as any,
        );
        return get.execute({ organization: { uuid: 'org' } } as any, 'team', {
            skipAuthorization: true,
        });
    };
    const resolved = (repositoryId?: string) =>
        resolveReviewSettings(
            getDefaultKodusConfigFile(),
            stored.configs,
            ...(repositoryId
                ? [
                      stored.repositories.find((r) => r.id === repositoryId)
                          .configs,
                  ]
                : []),
        );
    const runRisk = (riskCriteria: unknown) =>
        useCase.execute({
            organizationAndTeamData: { organizationId: 'org', teamId: 'team' },
            configValue: { riskCriteria },
            actor: { source: 'web', userId: 'user' },
            requestUser: { uuid: 'user' },
        } as any);
    return { run, runRisk, save, stored, reload, resolved, getTypeIntegration };
}

const labels = {
    id: 'docs',
    name: 'Docs',
    enabled: true,
    labels: ['docs-only'],
};
const teams = {
    id: 'platform',
    name: 'Platform',
    enabled: true,
    authorTeams: ['platform-team'],
};
const disabledTeams = {
    id: 'paused',
    name: 'Paused',
    enabled: false,
    authorTeams: ['backend'],
};
const NO_PROVIDER =
    'Connect a code provider before adding label or team conditions.';
const NO_LABELS = 'PR label conditions are unavailable on this provider.';
const NO_TEAMS =
    'Author team conditions are unavailable on this provider. Use provider usernames instead.';

/** Refused with a 400 and exactly this message. */
const expectRefused = async (save: Promise<unknown>, message: string) => {
    const error = await save.then(
        () => undefined,
        (e) => e,
    );
    expect(error).toBeInstanceOf(BadRequestException);
    expect(error.message).toBe(message);
};

const authors = {
    id: 'bots',
    name: 'Bots',
    enabled: true,
    authors: ['renovate[bot]'],
};

describe('approval policies with provider conditions (#3098)', () => {
    it('saves label and author team policies on a GitHub workspace and reloads them', async () => {
        const { run, save, reload, resolved } = setup([
            connection('gh', PlatformType.GITHUB),
        ]);
        const policies = [labels, teams, disabledTeams];
        await run(policies);
        expect(save).toHaveBeenCalledTimes(1);
        expect(resolved().approvalPolicies).toEqual(policies);
        const view = await reload();
        expect(view.configValue.configs.approvalPolicies).toMatchObject({
            level: 'global',
        });
        expect(view.configValue.configs.approvalPolicies.value).toEqual(
            policies,
        );
    });

    it('saves a disabled policy with author teams', async () => {
        const { run, save, resolved } = setup([
            connection('gh', PlatformType.GITHUB),
        ]);
        await run([disabledTeams]);
        expect(save).toHaveBeenCalledTimes(1);
        expect(resolved().approvalPolicies).toEqual([disabledTeams]);
    });

    it('saves an edit to another policy while a stored one keeps its label condition', async () => {
        const { run, save, resolved } = setup([
            connection('gh', PlatformType.GITHUB),
        ]);
        await run([labels, authors]);
        await run([labels, { ...authors, name: 'Renovate' }]);
        expect(save).toHaveBeenCalledTimes(2);
        expect(resolved().approvalPolicies).toEqual([
            labels,
            { ...authors, name: 'Renovate' },
        ]);
    });

    it('does not resolve a provider for policies without labels or teams', async () => {
        const { run, save, getTypeIntegration } = setup([]);
        await run([authors]);
        expect(getTypeIntegration).not.toHaveBeenCalled();
        expect(save).toHaveBeenCalledTimes(1);
    });

    it('still refuses label or team conditions without a connected provider', async () => {
        const { run, save } = setup([]);
        await expectRefused(run([disabledTeams]), NO_PROVIDER);
        expect(save).not.toHaveBeenCalled();
    });

    it.each([
        [PlatformType.BITBUCKET, [labels], NO_LABELS],
        [PlatformType.AZURE_REPOS, [labels], NO_LABELS],
        [PlatformType.FORGEJO, [teams], NO_TEAMS],
    ])(
        'still refuses conditions %s does not support',
        async (platform, policies, message) => {
            const { run, save } = setup([connection('c', platform)]);
            await expectRefused(run(policies), message);
            expect(save).not.toHaveBeenCalled();
        },
    );

    describe('a team with GitHub and GitLab connected', () => {
        const mixed = () =>
            setup(
                [
                    connection('gh', PlatformType.GITHUB),
                    connection('gl', PlatformType.GITLAB),
                    connection('bb', PlatformType.BITBUCKET),
                ],
                { gh: ['gh-repo'], gl: ['gl-repo'], bb: ['bb-repo'] },
            );

        it.each(['gh-repo', 'gl-repo'])(
            'saves at repository %s, resolving its connection from the repository',
            async (repositoryId) => {
                const { run, save, resolved, getTypeIntegration } = mixed();
                await run([labels, teams], repositoryId);
                expect(getTypeIntegration).toHaveBeenCalledWith(
                    { organizationId: 'org', teamId: 'team' },
                    { id: repositoryId },
                );
                expect(save).toHaveBeenCalledTimes(1);
                expect(resolved(repositoryId).approvalPolicies).toEqual([
                    labels,
                    teams,
                ]);
            },
        );

        it('refuses at the global scope, where the connection is ambiguous', async () => {
            const { run, save, getTypeIntegration } = mixed();
            await expectRefused(run([teams]), NO_PROVIDER);
            expect(getTypeIntegration).toHaveBeenCalledWith(
                { organizationId: 'org', teamId: 'team' },
                undefined,
            );
            expect(save).not.toHaveBeenCalled();
        });

        it('refuses labels at a repository its Bitbucket connection lists', async () => {
            const { run, save, stored } = mixed();
            stored.repositories.push({
                id: 'bb-repo',
                name: 'legacy',
                isSelected: true,
                configs: {},
                directories: [],
            });
            await expectRefused(run([labels], 'bb-repo'), NO_LABELS);
            expect(save).not.toHaveBeenCalled();
        });

        it('refuses at a repository id that two connections list', async () => {
            const { run, save } = setup(
                [
                    connection('gh', PlatformType.GITHUB),
                    connection('gl', PlatformType.GITLAB),
                ],
                { gh: ['gh-repo'], gl: ['gh-repo'] },
            );
            await expectRefused(run([labels], 'gh-repo'), NO_PROVIDER);
            expect(save).not.toHaveBeenCalled();
        });

        it('refuses at a repository no connection lists', async () => {
            const { run, save, stored } = mixed();
            stored.repositories.push({
                id: 'orphan',
                name: 'orphan',
                isSelected: true,
                configs: {},
                directories: [],
            });
            await expectRefused(run([labels], 'orphan'), NO_PROVIDER);
            expect(save).not.toHaveBeenCalled();
        });
    });
});

describe('risk rules scoped by author team', () => {
    const teamRule = {
        id: 'payments',
        name: 'Payments',
        enabled: true,
        instructions: 'Check charge changes.',
        authorTeams: ['payments-team'],
    };
    const excludedTeam = {
        id: 'kodus-ci-build',
        enabled: true,
        excludedAuthorTeams: ['release-team'],
    };

    it.each([
        PlatformType.GITHUB,
        PlatformType.GITLAB,
        PlatformType.AZURE_REPOS,
    ])('saves included and excluded teams on %s', async (platform) => {
        const { runRisk, save, resolved } = setup([connection('c', platform)]);
        await runRisk([teamRule, excludedTeam]);
        expect(save).toHaveBeenCalledTimes(1);
        expect(resolved().riskCriteria).toEqual([teamRule, excludedTeam]);
    });

    it.each([
        [PlatformType.BITBUCKET, [teamRule]],
        [PlatformType.FORGEJO, [excludedTeam]],
    ])('refuses team conditions on %s', async (platform, criteria) => {
        const { runRisk, save } = setup([connection('c', platform)]);
        await expectRefused(runRisk(criteria), NO_TEAMS);
        expect(save).not.toHaveBeenCalled();
    });

    it('refuses team conditions without a connected provider', async () => {
        const { runRisk, save } = setup([]);
        await expectRefused(
            runRisk([teamRule]),
            'Connect a code provider before adding team conditions.',
        );
        expect(save).not.toHaveBeenCalled();
    });

    it('saves usernames without resolving a provider', async () => {
        const { runRisk, save, resolved, getTypeIntegration } = setup([]);
        const rule = {
            id: 'payments',
            name: 'Payments',
            enabled: true,
            instructions: 'Check charge changes.',
            authors: ['alice'],
            excludedAuthors: ['renovate[bot]'],
        };
        await runRisk([rule]);
        expect(getTypeIntegration).not.toHaveBeenCalled();
        expect(save).toHaveBeenCalledTimes(1);
        expect(resolved().riskCriteria).toEqual([rule]);
    });
});
