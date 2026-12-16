import * as yaml from 'js-yaml';

import { UpdateOrCreateCodeReviewParameterUseCase } from '../update-or-create-code-review-parameter-use-case';

/**
 * groupingMode, limitationType, maxSuggestions and severityLimits no longer
 * affect a review. A save never stores them, whether they were stored before,
 * arrive in the payload (old CLI versions) or come from a synced
 * kodus-config.yml, and every other field survives.
 */
describe('UpdateOrCreateCodeReviewParameterUseCase — retired suggestionControl keys', () => {
    const RETIRED = {
        groupingMode: 'smart',
        limitationType: 'pr',
        maxSuggestions: 3,
        severityLimits: { low: 0, medium: 0, high: 2, critical: 0 },
    };
    const RETIRED_KEYS = Object.keys(RETIRED);

    const ORG = { organizationId: 'org-1', teamId: 'team-1' };

    const build = (
        storedConfigValue: Record<string, any> | null,
        centralized?: {
            scopedFile: Record<string, any>;
        },
    ) => {
        const createOrUpdateParametersUseCase = {
            execute: jest.fn().mockResolvedValue(true),
        };
        const centralizedConfigPrService = {
            getCentralizedRepositoryIfEnabled: jest
                .fn()
                .mockResolvedValue(
                    centralized
                        ? { id: 'central-repo-1', name: 'centralized-config' }
                        : null,
                ),
            getScopedKodusConfigFileContent: jest
                .fn()
                .mockResolvedValue(centralized?.scopedFile ?? null),
            createMutationPullRequestIfEnabled: jest.fn().mockResolvedValue(
                centralized
                    ? {
                          mode: 'centralized-pr',
                          prUrl: 'https://example.test/pr/1',
                          pending: true,
                      }
                    : { mode: 'direct' },
            ),
            buildCentralizedPath: jest
                .fn()
                .mockImplementation(({ repositoryFolder, relativePath }) =>
                    repositoryFolder === 'global'
                        ? relativePath
                        : `${repositoryFolder}/${relativePath}`,
                ),
        };
        const repositories = storedConfigValue?.repositories ?? [];

        const useCase = new UpdateOrCreateCodeReviewParameterUseCase(
            {
                findByKey: jest
                    .fn()
                    .mockResolvedValue(
                        storedConfigValue
                            ? { configValue: storedConfigValue }
                            : null,
                    ),
            } as any,
            createOrUpdateParametersUseCase as any,
            {
                findIntegrationConfigFormatted: jest.fn().mockResolvedValue(
                    repositories.map((repository: any) => ({
                        id: repository.id,
                        name: repository.name,
                        directories: [],
                    })),
                ),
            } as any,
            { emit: jest.fn() } as any,
            { ensure: jest.fn() } as any,
            { detectAndSaveReferences: jest.fn() } as any,
            { buildConfigKey: jest.fn().mockReturnValue('config-key') } as any,
            centralizedConfigPrService as any,
            { find: jest.fn().mockResolvedValue([]) } as any,
            {
                getBYOKConfig: jest.fn(),
                getSubscriptionStatus: jest.fn(),
            } as any,
            { execute: jest.fn().mockResolvedValue(undefined) } as any,
            {
                validateOrganizationLicense: jest.fn().mockResolvedValue({
                    valid: true,
                    subscriptionStatus: 'active',
                    planType: 'teams_byok',
                }),
            } as any,
            { codeReviewSettingsUpdated: jest.fn() } as any,
            { getTypeIntegration: jest.fn() } as any,
        );

        const stored = () => {
            const calls = createOrUpdateParametersUseCase.execute.mock.calls;
            expect(calls.length).toBeGreaterThan(0);
            return calls[calls.length - 1][1];
        };

        return {
            useCase,
            stored,
            centralizedConfigPrService,
        };
    };

    const expectNoRetiredKeys = (configs: Record<string, any> | undefined) => {
        for (const key of RETIRED_KEYS) {
            expect(configs?.suggestionControl ?? {}).not.toHaveProperty(key);
        }
    };

    const globalConfigValue = (configs: Record<string, any>) => ({
        id: 'global',
        name: 'Global',
        isSelected: true,
        configs,
        repositories: [
            {
                id: 'repo-1',
                name: 'my-app',
                isSelected: true,
                configs: {
                    suggestionControl: {
                        ...RETIRED,
                        severityLevelFilter: 'critical',
                    },
                    ignorePaths: ['dist/**'],
                },
                directories: [],
            },
        ],
    });

    it('drops the keys an old team stored at the global level on the next web save', async () => {
        const { useCase, stored } = build(
            globalConfigValue({
                runOnDraft: false,
                suggestionControl: { ...RETIRED, severityLevelFilter: 'high' },
            }),
        );

        await useCase.execute({
            actor: { source: 'web' },
            configValue: { automatedReviewActive: false },
            organizationAndTeamData: ORG,
            skipAuthorization: true,
        } as any);

        const configs = stored().configs;
        expectNoRetiredKeys(configs);
        expect(configs.suggestionControl).toEqual({
            severityLevelFilter: 'high',
        });
        expect(configs.runOnDraft).toBe(false);
        expect(configs.automatedReviewActive).toBe(false);
    });

    it('drops the keys an old team stored at a repository on the next save there', async () => {
        const { useCase, stored } = build(
            globalConfigValue({ automatedReviewActive: true }),
        );

        await useCase.execute({
            actor: { source: 'web' },
            configValue: { runOnDraft: false },
            organizationAndTeamData: ORG,
            repositoryId: 'repo-1',
            skipAuthorization: true,
        } as any);

        const repository = stored().repositories.find(
            (r: any) => r.id === 'repo-1',
        );
        expectNoRetiredKeys(repository.configs);
        expect(repository.configs.suggestionControl).toEqual({
            severityLevelFilter: 'critical',
        });
        expect(repository.configs.ignorePaths).toEqual(['dist/**']);
        expect(repository.configs.runOnDraft).toBe(false);
    });

    it('keeps an old team without the keys exactly as it was, plus the change', async () => {
        const { useCase, stored } = build(
            globalConfigValue({
                runOnDraft: false,
                suggestionControl: { severityLevelFilter: 'high' },
            }),
        );

        await useCase.execute({
            actor: { source: 'web' },
            configValue: { automatedReviewActive: false },
            organizationAndTeamData: ORG,
            skipAuthorization: true,
        } as any);

        expect(stored().configs).toEqual(
            expect.objectContaining({
                runOnDraft: false,
                automatedReviewActive: false,
                suggestionControl: { severityLevelFilter: 'high' },
            }),
        );
    });

    it('accepts an old CLI payload carrying the keys and does not store them', async () => {
        const { useCase, stored } = build(
            globalConfigValue({ automatedReviewActive: true }),
        );

        await expect(
            useCase.execute({
                actor: { source: 'cli' },
                configValue: {
                    suggestionControl: {
                        ...RETIRED,
                        severityLevelFilter: 'low',
                    },
                },
                organizationAndTeamData: ORG,
                repositoryId: 'repo-1',
                skipAuthorization: true,
            } as any),
        ).resolves.not.toThrow();

        const repository = stored().repositories.find(
            (r: any) => r.id === 'repo-1',
        );
        expectNoRetiredKeys(repository.configs);
        expect(repository.configs.suggestionControl).toEqual({
            severityLevelFilter: 'low',
        });
    });

    it('never stores the keys for a new team created with them', async () => {
        const { useCase, stored } = build(null);

        await useCase.execute({
            actor: { source: 'web' },
            configValue: {
                runOnDraft: false,
                suggestionControl: { ...RETIRED },
            },
            organizationAndTeamData: ORG,
            skipAuthorization: true,
        } as any);

        const configs = stored().configs;
        expectNoRetiredKeys(configs);
        expect(configs).not.toHaveProperty('suggestionControl');
        expect(configs.runOnDraft).toBe(false);
    });

    it('does not bring the keys in from a synced kodus-config.yml', async () => {
        const { useCase, stored } = build(
            globalConfigValue({ automatedReviewActive: true }),
        );

        await useCase.execute({
            actor: { source: 'sync' },
            configValue: {
                runOnDraft: true,
                suggestionControl: {
                    ...RETIRED,
                    severityLevelFilter: 'high',
                },
            },
            organizationAndTeamData: ORG,
            repositoryId: 'repo-1',
            skipAuthorization: true,
        } as any);

        const repository = stored().repositories.find(
            (r: any) => r.id === 'repo-1',
        );
        expectNoRetiredKeys(repository.configs);
        expect(repository.configs.suggestionControl).toEqual({
            severityLevelFilter: 'high',
        });
    });

    describe('centralized configuration', () => {
        const scopedFile = {
            runOnDraft: false,
            suggestionControl: { ...RETIRED, severityLevelFilter: 'high' },
        };

        it('opens no PR when the retired keys are the only difference', async () => {
            const { useCase, centralizedConfigPrService } = build(
                globalConfigValue({
                    runOnDraft: false,
                    suggestionControl: { severityLevelFilter: 'high' },
                }),
                { scopedFile },
            );

            const result = await useCase.execute({
                actor: { source: 'web', userEmail: 'user@test.dev' },
                configValue: { runOnDraft: false },
                organizationAndTeamData: ORG,
                skipAuthorization: true,
            } as any);

            expect(
                centralizedConfigPrService.createMutationPullRequestIfEnabled,
            ).not.toHaveBeenCalled();
            expect(result).toEqual(
                expect.objectContaining({
                    message: expect.stringContaining('No centralized changes'),
                }),
            );
        });

        it('writes the file without the keys when a real change opens a PR', async () => {
            const { useCase, centralizedConfigPrService } = build(
                globalConfigValue({
                    runOnDraft: false,
                    suggestionControl: { severityLevelFilter: 'high' },
                }),
                { scopedFile },
            );

            await useCase.execute({
                actor: { source: 'web', userEmail: 'user@test.dev' },
                configValue: { isRequestChangesActive: true },
                organizationAndTeamData: ORG,
                skipAuthorization: true,
            } as any);

            const request =
                centralizedConfigPrService.createMutationPullRequestIfEnabled
                    .mock.calls[0][0];
            const [file] = request.files({ repositoryFolder: 'global' });
            const parsed = yaml.load(file.content) as Record<string, any>;

            expectNoRetiredKeys(parsed);
            expect(parsed.suggestionControl).toEqual({
                severityLevelFilter: 'high',
            });
            expect(parsed.runOnDraft).toBe(false);
            expect(parsed.isRequestChangesActive).toBe(true);
        });
    });
});
