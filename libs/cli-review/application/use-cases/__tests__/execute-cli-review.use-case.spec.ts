import { ExecuteCliReviewUseCase } from '../execute-cli-review.use-case';
import type { CliReviewPipelineContext } from '@libs/cli-review/pipeline/context/cli-review-pipeline.context';
import CodeBaseConfigService from '@libs/ee/codeBase/codeBaseConfig.service';
import {
    KodyRulesScope,
    KodyRulesStatus,
} from '@libs/kodyRules/domain/interfaces/kodyRules.interface';
import { buildOrchestratorInput } from '@libs/code-review/pipeline/stages/build-orchestrator-input';
import { judgeKodyRulesSharded } from '@libs/code-review/infrastructure/agents/collaborators/kody-rules-sharded.judge';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { resolveKodyLearningSettings } from '@libs/common/utils/kody-rules/kody-learning-settings';

/**
 * We test the private helpers via the public execute() path and
 * via direct access using (useCase as any) for unit-level coverage.
 */

// ---------------------------------------------------------------------------
// Helpers & Mocks
// ---------------------------------------------------------------------------

function createMocks() {
    const converter = {
        convertToFileChanges: jest.fn().mockReturnValue([
            {
                filename: 'src/index.ts',
                patch: '+ hello',
                status: 'modified',
                additions: 1,
                deletions: 0,
                changes: 1,
                sha: 'abc',
            },
        ]),
    };

    const pipelineStrategy = {
        configureStages: jest.fn().mockReturnValue([]),
        getPipelineName: jest.fn().mockReturnValue('CliReviewPipeline'),
    };

    const parametersService = {
        findByKey: jest.fn(),
    };

    const automationExecutionService = {
        create: jest
            .fn()
            .mockResolvedValue({ uuid: 'exec-1', dataExecution: {} }),
        update: jest.fn().mockResolvedValue(undefined),
    };

    const teamAutomationService = {
        find: jest.fn().mockResolvedValue([{ uuid: 'ta-1' }]),
    };

    const kodyRulesService = {
        findLiveRulesByOrganizationId: jest.fn().mockResolvedValue(null),
        // Default: nothing to reconcile (returns null → caller keeps loaded rules).
        syncRulesWithPlanLimit: jest.fn().mockResolvedValue(null),
    };

    const kodyRulesValidationService = {
        filterKodyRules: jest.fn().mockReturnValue({
            standardRules: [],
            memoryRules: [],
        }),
    };

    const pipelineObserver = {
        onPipelineStart: jest.fn().mockResolvedValue(undefined),
        onPipelineFinish: jest.fn().mockResolvedValue(undefined),
        onStageStart: jest.fn().mockResolvedValue(undefined),
        onStageFinish: jest.fn().mockResolvedValue(undefined),
        onStageError: jest.fn().mockResolvedValue(undefined),
        onStageSkipped: jest.fn().mockResolvedValue(undefined),
    };

    const codeManagementService = {
        getTypeIntegration: jest.fn().mockResolvedValue(null),
        getDefaultBranch: jest.fn().mockResolvedValue('develop'),
        connectionIdFor: jest.fn().mockResolvedValue(undefined),
    };

    // Default: what the stored global and repository levels say, i.e. no
    // directory override and no kodus-config.yml.
    const licenseService = {
        validateOrganizationLicense: jest.fn().mockResolvedValue({
            valid: true,
            subscriptionStatus: 'active',
            planType: 'teams_byok_monthly',
        }),
    };

    const codeBaseConfigService = {
        getMergedCodeReviewConfigs: jest
            .fn()
            .mockImplementation(async (_org, repository, parameter) =>
                resolveKodyLearningSettings(parameter, repository.id),
            ),
    };

    const useCase = new ExecuteCliReviewUseCase(
        converter as any,
        pipelineStrategy as any,
        codeManagementService as any,
        parametersService as any,
        automationExecutionService as any,
        teamAutomationService as any,
        kodyRulesService as any,
        kodyRulesValidationService as any,
        pipelineObserver as any,
        codeBaseConfigService as any,
        licenseService as any,
    );

    return {
        useCase,
        licenseService,
        codeManagementService,
        codeBaseConfigService,
        converter,
        pipelineStrategy,
        parametersService,
        automationExecutionService,
        teamAutomationService,
        kodyRulesService,
        kodyRulesValidationService,
        pipelineObserver,
    };
}

function makeRule(overrides: Record<string, any> = {}) {
    return {
        uuid: 'rule-1',
        title: 'Test Rule',
        rule: 'Do not use var',
        status: KodyRulesStatus.ACTIVE,
        severity: 'high',
        repositoryId: 'global',
        ...overrides,
    };
}

// ---------------------------------------------------------------------------
// Tests: resolveRepositoryFromRemote
// ---------------------------------------------------------------------------

describe('ExecuteCliReviewUseCase', () => {
    /**
     * Regression coverage for issue #1541. This used to default to the literal
     * 'github', which is wrong twice over: it names a platform the
     * organization may not use, and its lowercase spelling never matches
     * PlatformType.GITHUB ('GITHUB'), so the repository lookup it feeds could
     * not hit even for real GitHub users.
     */
    describe('resolveCliPlatform', () => {
        it('uses the platform the CLI inferred from a known SaaS host', async () => {
            const { useCase, codeManagementService } = createMocks();

            const result = await (useCase as any).resolveCliPlatform(
                { organizationId: 'org-1', teamId: 'team-1' },
                { inferredPlatform: PlatformType.GITHUB },
                false,
            );

            expect(result).toBe(PlatformType.GITHUB);
            expect(
                codeManagementService.getTypeIntegration,
            ).not.toHaveBeenCalled();
        });

        it('falls back to the connected integration for a self-managed host', async () => {
            const { useCase, codeManagementService } = createMocks();
            codeManagementService.getTypeIntegration.mockResolvedValue(
                PlatformType.GITLAB,
            );

            const result = await (useCase as any).resolveCliPlatform(
                { organizationId: 'org-1', teamId: 'team-1' },
                { remote: 'https://gitlab.acme.com/group/repo.git' },
                false,
            );

            expect(result).toBe(PlatformType.GITLAB);
        });

        it('never guesses GitHub when the organization has no integration', async () => {
            const { useCase, codeManagementService } = createMocks();
            codeManagementService.getTypeIntegration.mockResolvedValue(null);

            const result = await (useCase as any).resolveCliPlatform(
                { organizationId: 'org-1', teamId: 'team-1' },
                { remote: 'https://gitlab.acme.com/group/repo.git' },
                false,
            );

            expect(result).toBeUndefined();
        });

        it('skips the integration lookup for anonymous trial traffic', async () => {
            const { useCase, codeManagementService } = createMocks();

            const result = await (useCase as any).resolveCliPlatform(
                { organizationId: 'org-1', teamId: 'team-1' },
                { remote: 'https://gitlab.acme.com/group/repo.git' },
                true,
            );

            expect(result).toBeUndefined();
            expect(
                codeManagementService.getTypeIntegration,
            ).not.toHaveBeenCalled();
        });

        it('degrades to undefined when the lookup blows up', async () => {
            const { useCase, codeManagementService } = createMocks();
            codeManagementService.getTypeIntegration.mockRejectedValue(
                new Error('db down'),
            );

            await expect(
                (useCase as any).resolveCliPlatform(
                    { organizationId: 'org-1', teamId: 'team-1' },
                    { remote: 'https://gitlab.acme.com/group/repo.git' },
                    false,
                ),
            ).resolves.toBeUndefined();
        });
    });

    describe('resolveRepoScopedSettings', () => {
        const org = { organizationId: 'org-1', teamId: 'team-1' };
        const changedFiles = [{ filename: 'services/billing/pay.ts' }];
        const parameter = (repoConfigs: Record<string, unknown> = {}) => ({
            configs: {},
            repositories: [{ id: 'repo-1', name: 'api', configs: repoConfigs }],
        });
        const resolve = (useCase: any, stored: any, repoId = 'repo-1') =>
            useCase.resolveRepoScopedSettings(
                org,
                { id: repoId, name: 'api' },
                stored,
                changedFiles,
            );

        it('takes the setting from the resolution PR reviews use, with the changed files for directories', async () => {
            const { useCase, codeBaseConfigService } = createMocks();
            // A directory override or kodus-config.yml turns it on.
            codeBaseConfigService.getMergedCodeReviewConfigs.mockResolvedValue({
                repoInstructionsEnabled: true,
            });
            const stored = parameter();

            await expect(resolve(useCase, stored)).resolves.toEqual({
                enabled: true,
                baseRef: 'develop',
            });
            expect(
                codeBaseConfigService.getMergedCodeReviewConfigs,
            ).toHaveBeenCalledWith(
                org,
                { id: 'repo-1', name: 'api' },
                stored,
                'develop',
                changedFiles,
            );
        });

        it('lets a directory or kodus-config.yml turn off what the repository turned on', async () => {
            const { useCase, codeBaseConfigService } = createMocks();
            codeBaseConfigService.getMergedCodeReviewConfigs.mockResolvedValue({
                repoInstructionsEnabled: false,
            });

            await expect(
                resolve(useCase, parameter({ repoInstructionsEnabled: true })),
            ).resolves.toEqual({ enabled: false, baseRef: undefined });
        });

        it("keeps the repository's own setting when the merged config cannot be read", async () => {
            const { useCase, codeBaseConfigService } = createMocks();
            codeBaseConfigService.getMergedCodeReviewConfigs.mockRejectedValue(
                new Error('yml read failed'),
            );

            await expect(
                resolve(useCase, parameter({ repoInstructionsEnabled: true })),
            ).resolves.toEqual({ enabled: true, baseRef: 'develop' });
        });

        it("keeps the repository's own setting with no branch when the lookup fails, so the review skips them and says why", async () => {
            const { useCase, codeManagementService, codeBaseConfigService } =
                createMocks();
            codeManagementService.getDefaultBranch.mockRejectedValue(
                new Error('404'),
            );

            await expect(
                resolve(useCase, parameter({ repoInstructionsEnabled: true })),
            ).resolves.toEqual({ enabled: true, baseRef: undefined });
            expect(
                codeBaseConfigService.getMergedCodeReviewConfigs,
            ).not.toHaveBeenCalled();
        });

        it('takes the review mode from the repository, its directory or kodus-config.yml, as PR reviews do', async () => {
            const { useCase, codeBaseConfigService } = createMocks();
            codeBaseConfigService.getMergedCodeReviewConfigs.mockResolvedValue({
                reviewMode: 'heavy',
            });

            await expect(resolve(useCase, parameter())).resolves.toMatchObject({
                reviewMode: 'heavy',
            });
        });

        it("keeps the repository's stored review mode over the global one when the merged config cannot be read", async () => {
            const { useCase, codeBaseConfigService } = createMocks();
            codeBaseConfigService.getMergedCodeReviewConfigs.mockRejectedValue(
                new Error('yml read failed'),
            );

            await expect(
                resolve(useCase, {
                    configs: { reviewMode: 'balanced' },
                    repositories: [
                        {
                            id: 'repo-1',
                            name: 'api',
                            configs: { reviewMode: 'heavy' },
                        },
                    ],
                }),
            ).resolves.toMatchObject({ reviewMode: 'heavy' });
        });

        it('uses the global review mode when the repository is unknown', async () => {
            const { useCase } = createMocks();

            await expect(
                resolve(
                    useCase,
                    { configs: { reviewMode: 'heavy' } },
                    'global',
                ),
            ).resolves.toMatchObject({ reviewMode: 'heavy' });
        });

        it('asks the git host nothing when the repository is unknown', async () => {
            const { useCase, codeManagementService } = createMocks();

            await expect(
                resolve(
                    useCase,
                    { configs: { repoInstructionsEnabled: true } },
                    'global',
                ),
            ).resolves.toEqual({ enabled: true, baseRef: undefined });
            expect(
                codeManagementService.getDefaultBranch,
            ).not.toHaveBeenCalled();
        });
    });

    describe('resolveRepositoryFromRemote', () => {
        let useCase: any;

        beforeEach(() => {
            const { useCase: uc } = createMocks();
            useCase = uc;
        });

        it('should return "global" when remote is undefined', () => {
            const result = useCase.resolveRepositoryFromRemote(undefined, []);
            expect(result).toEqual({ id: 'global', name: null });
        });

        it('should return "global" when repositories list is empty', () => {
            const result = useCase.resolveRepositoryFromRemote(
                'https://github.com/org/repo.git',
                [],
            );
            expect(result).toEqual({ id: 'global', name: null });
        });

        it('should match HTTPS remote to http_url', () => {
            const repos = [
                {
                    id: '123',
                    name: 'my-repo',
                    http_url: 'https://github.com/org/my-repo',
                },
            ];

            const result = useCase.resolveRepositoryFromRemote(
                'https://github.com/org/my-repo.git',
                repos,
            );
            expect(result).toEqual({ id: '123', name: 'my-repo' });
        });

        it('should match SSH remote to http_url', () => {
            const repos = [
                {
                    id: '456',
                    name: 'backend',
                    http_url: 'https://github.com/company/backend',
                },
            ];

            const result = useCase.resolveRepositoryFromRemote(
                'git@github.com:company/backend.git',
                repos,
            );
            expect(result).toEqual({ id: '456', name: 'backend' });
        });

        it('should match case-insensitively', () => {
            const repos = [
                {
                    id: '789',
                    name: 'MyRepo',
                    http_url: 'https://github.com/Org/MyRepo',
                },
            ];

            const result = useCase.resolveRepositoryFromRemote(
                'https://github.com/org/myrepo.git',
                repos,
            );
            expect(result).toEqual({ id: '789', name: 'MyRepo' });
        });

        it('should fallback to name matching when http_url does not match', () => {
            const repos = [
                {
                    id: '999',
                    name: 'my-project',
                    http_url: 'https://gitlab.com/other-org/my-project',
                },
            ];

            const result = useCase.resolveRepositoryFromRemote(
                'https://github.com/org/my-project.git',
                repos,
            );
            expect(result).toEqual({ id: '999', name: 'my-project' });
        });

        it('should fallback to name matching (case-insensitive)', () => {
            const repos = [
                {
                    id: '111',
                    name: 'MyProject',
                    http_url: 'https://gitlab.com/other/something-else',
                },
            ];

            const result = useCase.resolveRepositoryFromRemote(
                'git@github.com:org/myproject.git',
                repos,
            );
            expect(result).toEqual({ id: '111', name: 'MyProject' });
        });

        it('should return "global" when no match is found', () => {
            const repos = [
                {
                    id: '222',
                    name: 'unrelated',
                    http_url: 'https://github.com/org/unrelated',
                },
            ];

            const result = useCase.resolveRepositoryFromRemote(
                'https://github.com/org/totally-different.git',
                repos,
            );
            expect(result).toEqual({ id: 'global', name: null });
        });

        it('should handle repos without http_url and fallback to name', () => {
            const repos = [{ id: '333', name: 'no-url-repo' }];

            const result = useCase.resolveRepositoryFromRemote(
                'https://github.com/org/no-url-repo.git',
                repos,
            );
            expect(result).toEqual({ id: '333', name: 'no-url-repo' });
        });

        it('should match with trailing slashes in remote', () => {
            const repos = [
                {
                    id: '444',
                    name: 'repo',
                    http_url: 'https://github.com/org/repo',
                },
            ];

            const result = useCase.resolveRepositoryFromRemote(
                'https://github.com/org/repo/',
                repos,
            );
            expect(result).toEqual({ id: '444', name: 'repo' });
        });
    });

    // -----------------------------------------------------------------------
    // Tests: normalizeGitUrl
    // -----------------------------------------------------------------------

    describe('normalizeGitUrl', () => {
        let useCase: any;

        beforeEach(() => {
            const { useCase: uc } = createMocks();
            useCase = uc;
        });

        it('should strip https protocol', () => {
            expect(useCase.normalizeGitUrl('https://github.com/org/repo')).toBe(
                'github.com/org/repo',
            );
        });

        it('should strip git@ prefix and convert colon to slash', () => {
            expect(useCase.normalizeGitUrl('git@github.com:org/repo.git')).toBe(
                'github.com/org/repo',
            );
        });

        it('should lowercase', () => {
            expect(useCase.normalizeGitUrl('https://GitHub.com/Org/Repo')).toBe(
                'github.com/org/repo',
            );
        });
    });

    // -----------------------------------------------------------------------
    // Tests: extractRepoNameFromRemote
    // -----------------------------------------------------------------------

    describe('extractRepoNameFromRemote', () => {
        let useCase: any;

        beforeEach(() => {
            const { useCase: uc } = createMocks();
            useCase = uc;
        });

        it('should extract name from HTTPS URL', () => {
            expect(
                useCase.extractRepoNameFromRemote(
                    'https://github.com/org/my-repo.git',
                ),
            ).toBe('my-repo');
        });

        it('should extract name without .git suffix', () => {
            expect(
                useCase.extractRepoNameFromRemote(
                    'https://github.com/org/my-repo',
                ),
            ).toBe('my-repo');
        });

        it('should return null for invalid URL', () => {
            expect(useCase.extractRepoNameFromRemote('not-a-url')).toBeNull();
        });
    });

    // -----------------------------------------------------------------------
    // Tests: loadUserConfigWithRules
    // -----------------------------------------------------------------------

    describe('loadUserConfigWithRules', () => {
        const orgAndTeam = {
            organizationId: 'org-1',
            teamId: 'team-1',
        };

        it('should return default config when params not found', async () => {
            const { useCase, parametersService } = createMocks();
            parametersService.findByKey.mockResolvedValue(null);

            const result = await (useCase as any).loadUserConfigWithRules(
                orgAndTeam,
            );

            expect(result.repositoryId).toBe('global');
            expect(result.repositoryName).toBeNull();
            expect(result.config).toBeDefined();
        });

        it('should load kody rules and filter by resolved repositoryId', async () => {
            const {
                useCase,
                parametersService,
                kodyRulesService,
                kodyRulesValidationService,
            } = createMocks();

            const globalRule = makeRule({
                uuid: 'r1',
                repositoryId: 'global',
            });
            const repoRule = makeRule({
                uuid: 'r2',
                repositoryId: '123',
                title: 'Repo Rule',
            });

            parametersService.findByKey.mockResolvedValue({
                toObject: () => ({
                    configValue: {
                        configs: { reviewOptions: { bug: true } },
                        repositories: [
                            {
                                id: '123',
                                name: 'my-repo',
                                http_url: 'https://github.com/org/my-repo',
                            },
                        ],
                    },
                }),
            });

            kodyRulesService.findLiveRulesByOrganizationId.mockResolvedValue({
                toObject: () => ({
                    rules: [globalRule, repoRule],
                }),
            });

            kodyRulesValidationService.filterKodyRules.mockReturnValue({
                standardRules: [globalRule, repoRule],
                memoryRules: [],
            });

            const result = await (useCase as any).loadUserConfigWithRules(
                orgAndTeam,
                { remote: 'https://github.com/org/my-repo.git' },
            );

            expect(result.repositoryId).toBe('123');
            expect(result.repositoryName).toBe('my-repo');
            expect(result.config.kodyRules).toHaveLength(2);
            expect(
                kodyRulesValidationService.filterKodyRules,
            ).toHaveBeenCalledWith(
                [globalRule, repoRule],
                '123',
                undefined,
                undefined,
                undefined,
            );
        });

        it.each([
            [
                'the repository opted in',
                {},
                { repoInstructionsEnabled: true },
                true,
            ],
            [
                'the repository opted out under a global on',
                { repoInstructionsEnabled: true },
                { repoInstructionsEnabled: false },
                false,
            ],
            [
                'only the global level opted in',
                { repoInstructionsEnabled: true },
                {},
                true,
            ],
        ])(
            'resolves coding-agent instructions like PR reviews, with no directory or kodus-config.yml override: %s',
            async (_label, globalConfigs, repoConfigs, expected) => {
                const {
                    useCase,
                    parametersService,
                    kodyRulesService,
                    codeBaseConfigService,
                } = createMocks();
                const changedFiles = [{ filename: 'src/index.ts' }];
                parametersService.findByKey.mockResolvedValue({
                    toObject: () => ({
                        configValue: {
                            configs: globalConfigs,
                            repositories: [
                                {
                                    id: '123',
                                    name: 'my-repo',
                                    http_url: 'https://github.com/org/my-repo',
                                    configs: repoConfigs,
                                },
                            ],
                        },
                    }),
                });
                kodyRulesService.findLiveRulesByOrganizationId.mockResolvedValue(
                    null,
                );

                const result = await (useCase as any).loadUserConfigWithRules(
                    orgAndTeam,
                    { remote: 'https://github.com/org/my-repo.git' },
                    changedFiles,
                );

                expect(result.config.repoInstructionsEnabled).toBe(expected);
                expect(result.reviewBaseRef).toBe(
                    expected ? 'develop' : undefined,
                );
                expect(
                    codeBaseConfigService.getMergedCodeReviewConfigs,
                ).toHaveBeenCalledWith(
                    orgAndTeam,
                    { id: '123', name: 'my-repo' },
                    expect.objectContaining({ configs: globalConfigs }),
                    'develop',
                    changedFiles,
                );
            },
        );

        it('runs the review mode of the repository matched by git remote, not only the global one', async () => {
            const {
                useCase,
                parametersService,
                kodyRulesService,
                codeBaseConfigService,
            } = createMocks();
            parametersService.findByKey.mockResolvedValue({
                toObject: () => ({
                    configValue: {
                        configs: {},
                        repositories: [
                            {
                                id: '123',
                                name: 'my-repo',
                                http_url: 'https://github.com/org/my-repo',
                                configs: { reviewMode: 'heavy' },
                            },
                        ],
                    },
                }),
            });
            kodyRulesService.findLiveRulesByOrganizationId.mockResolvedValue(
                null,
            );
            codeBaseConfigService.getMergedCodeReviewConfigs.mockResolvedValue({
                reviewMode: 'heavy',
            });

            const result = await (useCase as any).loadUserConfigWithRules(
                orgAndTeam,
                { remote: 'https://github.com/org/my-repo.git' },
            );

            expect(result.config.reviewMode).toBe('heavy');
        });

        it('should use "global" repositoryId when no git context', async () => {
            const {
                useCase,
                parametersService,
                kodyRulesService,
                kodyRulesValidationService,
            } = createMocks();

            parametersService.findByKey.mockResolvedValue({
                toObject: () => ({
                    configValue: {
                        configs: {},
                        repositories: [
                            {
                                id: '123',
                                name: 'my-repo',
                                http_url: 'https://github.com/org/my-repo',
                            },
                        ],
                    },
                }),
            });

            kodyRulesService.findLiveRulesByOrganizationId.mockResolvedValue({
                toObject: () => ({ rules: [] }),
            });

            const result = await (useCase as any).loadUserConfigWithRules(
                orgAndTeam,
                undefined,
            );

            expect(result.repositoryId).toBe('global');
            expect(result.repositoryName).toBeNull();
            expect(
                kodyRulesValidationService.filterKodyRules,
            ).toHaveBeenCalledWith(
                [],
                'global',
                undefined,
                undefined,
                undefined,
            );
        });

        it('should return default config on error', async () => {
            const { useCase, parametersService } = createMocks();
            parametersService.findByKey.mockRejectedValue(
                new Error('DB connection failed'),
            );

            const result = await (useCase as any).loadUserConfigWithRules(
                orgAndTeam,
            );

            expect(result.repositoryId).toBe('global');
            expect(result.repositoryName).toBeNull();
            expect(result.config).toBeDefined();
        });

        // Fail-safe: a CLI review reconciles the plan lock before applying
        // rules, so a paid org whose rules were left parked (webhook missed)
        // still runs with them reactivated in this review.
        it('reconciles plan-locked rules and applies the synced set', async () => {
            const {
                useCase,
                parametersService,
                kodyRulesService,
                kodyRulesValidationService,
            } = createMocks();

            const lockedRule = makeRule({
                uuid: 'r-locked',
                repositoryId: 'global',
                status: KodyRulesStatus.PAUSED,
                lockedByPlan: true,
            });
            const unlockedRule = {
                ...lockedRule,
                status: KodyRulesStatus.ACTIVE,
                lockedByPlan: false,
            };

            parametersService.findByKey.mockResolvedValue({
                toObject: () => ({
                    configValue: { configs: {}, repositories: [] },
                }),
            });
            kodyRulesService.findLiveRulesByOrganizationId.mockResolvedValue({
                toObject: () => ({ rules: [lockedRule] }),
            });
            // Paid plan → sync reactivates and returns the fresh doc.
            kodyRulesService.syncRulesWithPlanLimit.mockResolvedValue({
                toObject: () => ({ rules: [unlockedRule] }),
            });
            kodyRulesValidationService.filterKodyRules.mockReturnValue({
                standardRules: [unlockedRule],
                memoryRules: [],
            });

            await (useCase as any).loadUserConfigWithRules(
                orgAndTeam,
                undefined,
            );

            expect(
                kodyRulesService.syncRulesWithPlanLimit,
            ).toHaveBeenCalledWith(orgAndTeam, {
                entity: expect.anything(),
            });
            // filterKodyRules must see the SYNCED (ACTIVE) rule, not the parked one.
            expect(
                kodyRulesValidationService.filterKodyRules,
            ).toHaveBeenCalledWith(
                [unlockedRule],
                'global',
                undefined,
                undefined,
                undefined,
            );
        });
    });

    // -----------------------------------------------------------------------
    // Tests: execute (integration-level with mocks)
    // -----------------------------------------------------------------------

    describe('execute', () => {
        const orgAndTeam = {
            organizationId: 'org-1',
            teamId: 'team-1',
        };

        describe('custom agents', () => {
            const lists = (id: string, kind = 'doc') => ({
                customAgents: [{ id, enabled: true }],
                knowledge: [
                    {
                        path:
                            kind === 'skill'
                                ? `skills/${id}/SKILL.md`
                                : `docs/${id}.md`,
                        kind,
                        linkedTo: [{ agentId: id }],
                    },
                ],
            });
            const global = lists('global-agent');
            const repo = lists('repo-agent');
            const none = { customAgents: [], knowledge: [] };
            const remote = 'https://github.com/team/api';

            function setup(configs: object, saved: object, directory?: object) {
                const mocks = createMocks();
                const repository = {
                    id: '123',
                    name: 'api',
                    http_url: remote,
                    configs: saved,
                    directories: directory
                        ? [{ id: 'src', path: '/src', configs: directory }]
                        : [],
                };
                mocks.parametersService.findByKey.mockResolvedValue({
                    toObject: () => ({
                        configValue: { configs, repositories: [repository] },
                    }),
                });
                // Exercise the PR merge for the converter's src/index.ts.
                // Agents and guides are stored in Kodus, so no YAML is needed.
                const base = Object.create(CodeBaseConfigService.prototype);
                base.DEFAULT_CONFIG = {
                    kodusConfigFileOverridesWebPreferences: false,
                };
                const merge =
                    mocks.codeBaseConfigService.getMergedCodeReviewConfigs;
                merge.mockImplementation(
                    base.getMergedCodeReviewConfigs.bind(base),
                );

                const execute = jest.fn(
                    async (ctx: CliReviewPipelineContext) => ({
                        ...ctx,
                        cliResponse: {
                            summary: 'ok',
                            issues: [],
                            filesAnalyzed: 1,
                            duration: 1,
                        },
                    }),
                );
                mocks.pipelineStrategy.configureStages.mockReturnValue([
                    { stageName: 'capture', execute },
                ]);
                const review = async (url = remote) => {
                    await mocks.useCase.execute({
                        organizationAndTeamData: orgAndTeam,
                        input: { diff: '+ hello' },
                        gitContext: { remote: url, branch: 'feature' },
                    });
                    return execute.mock.calls[0][0];
                };
                return { review, merge, host: mocks.codeManagementService };
            }

            it.each([
                ['runs a repository-only agent', {}, repo, repo],
                ['replaces the global lists', global, repo, repo],
                ['inherits absent lists', global, {}, global],
                ['honors explicit empty lists', global, none, none],
            ])('%s', async (_, configs, saved, expected) => {
                const { review } = setup(configs, saved);
                const { customAgents, knowledge } = (await review())
                    .codeReviewConfig;
                expect({ customAgents, knowledge }).toEqual(expected);
            });

            it('includes directory agents and reads guides on the default branch even with instructions off', async () => {
                const dir = lists('directory-agent', 'skill');
                const { review } = setup(global, repo, dir);
                const context = await review();

                expect(context.codeReviewConfig).toMatchObject({
                    customAgents: [...repo.customAgents, ...dir.customAgents],
                    knowledge: [...repo.knowledge, ...dir.knowledge],
                    repoInstructionsEnabled: false,
                });
                expect(context.pullRequest.base.ref).toBe('develop');
            });

            it('falls back to each stored list independently if the merge fails', async () => {
                const { review, merge } = setup(global, { knowledge: [] });
                merge.mockRejectedValue(new Error('merge failed'));

                expect((await review()).codeReviewConfig).toMatchObject({
                    customAgents: global.customAgents,
                    knowledge: [],
                });
            });

            it('keeps the repository lists without guessing a branch if the lookup fails', async () => {
                const { review, host } = setup(global, repo);
                host.getDefaultBranch.mockRejectedValue(new Error('offline'));

                const context = await review();

                expect(context.codeReviewConfig).toMatchObject(repo);
                expect(context.pullRequest.base.ref).toBeUndefined();
            });

            it('keeps the global lists for an unmatched remote', async () => {
                const { review, host } = setup(global, repo);
                const context = await review('https://github.com/team/other');

                expect(context.codeReviewConfig).toMatchObject(global);
                expect(host.getDefaultBranch).not.toHaveBeenCalled();
            });
        });

        it('should use global repositoryId in trial mode', async () => {
            const { useCase, pipelineStrategy, kodyRulesService } =
                createMocks();

            // Mock pipeline execution to return a valid cliResponse
            const mockExecute = jest
                .spyOn(
                    require('@libs/core/infrastructure/pipeline/services/pipeline-executor.service')
                        .PipelineExecutor.prototype,
                    'execute',
                )
                .mockResolvedValue({
                    cliResponse: {
                        summary: 'No issues',
                        issues: [],
                        filesAnalyzed: 1,
                        duration: 100,
                    },
                });

            const result = await useCase.execute({
                organizationAndTeamData: orgAndTeam,
                input: { diff: '+ hello' },
                isTrialMode: true,
            });

            // In trial mode, should NOT load kody rules
            expect(
                kodyRulesService.findLiveRulesByOrganizationId,
            ).not.toHaveBeenCalled();
            expect(result.issues).toHaveLength(0);

            mockExecute.mockRestore();
        });

        it('runs heavy only when asked, and --fast with --heavy as fast only', async () => {
            const { useCase } = createMocks();
            jest.spyOn(
                useCase as any,
                'loadUserConfigWithRules',
            ).mockResolvedValue({
                config: (useCase as any).getDefaultConfig(),
                repositoryId: 'global',
                repositoryName: null,
            });
            const seen: any[] = [];
            const mockExecute = jest
                .spyOn(
                    require('@libs/core/infrastructure/pipeline/services/pipeline-executor.service')
                        .PipelineExecutor.prototype,
                    'execute',
                )
                .mockImplementation(async (context: any) => {
                    seen.push(context);
                    return {
                        cliResponse: {
                            summary: 'No issues',
                            issues: [],
                            filesAnalyzed: 1,
                            duration: 100,
                        },
                    };
                });

            for (const config of [
                {},
                { heavy: true },
                { fast: true, heavy: true },
            ]) {
                await useCase.execute({
                    organizationAndTeamData: orgAndTeam,
                    input: { diff: '+ hello', config } as any,
                    isTrialMode: false,
                });
            }
            // A trial review never runs heavy, whatever the request asks.
            await useCase.execute({
                organizationAndTeamData: orgAndTeam,
                input: { diff: '+ hello', config: { heavy: true } } as any,
                isTrialMode: true,
            });

            expect(seen.map((c) => c.heavy)).toEqual([
                false,
                true,
                false,
                false,
            ]);
            expect(
                seen.map((c) => c.codeReviewConfig?.reviewMode === 'fast'),
            ).toEqual([false, false, true, false]);

            mockExecute.mockRestore();
        });

        it('runs Balanced and says why when the plan does not run heavy', async () => {
            const { useCase, licenseService } = createMocks();
            jest.spyOn(
                useCase as any,
                'loadUserConfigWithRules',
            ).mockResolvedValue({
                config: (useCase as any).getDefaultConfig(),
                repositoryId: 'global',
                repositoryName: null,
            });
            const seen: any[] = [];
            const mockExecute = jest
                .spyOn(
                    require('@libs/core/infrastructure/pipeline/services/pipeline-executor.service')
                        .PipelineExecutor.prototype,
                    'execute',
                )
                .mockImplementation(async (context: any) => {
                    seen.push(context);
                    return {
                        cliResponse: {
                            summary: 'No issues',
                            issues: [],
                            filesAnalyzed: 1,
                            duration: 100,
                        },
                    };
                });
            licenseService.validateOrganizationLicense.mockResolvedValue({
                valid: true,
                subscriptionStatus: 'active',
                planType: 'free_byok',
            });

            const asked = await useCase.execute({
                organizationAndTeamData: orgAndTeam,
                input: { diff: '+ hello', config: { heavy: true } } as any,
                isTrialMode: false,
            });
            const notAsked = await useCase.execute({
                organizationAndTeamData: orgAndTeam,
                input: { diff: '+ hello', config: {} } as any,
                isTrialMode: false,
            });

            expect(seen.map((c) => c.heavy)).toEqual([false, false]);
            expect(asked.notices).toEqual([
                expect.stringContaining(
                    'Heavy mode is available on the Teams and Enterprise plans',
                ),
            ]);
            expect(notAsked.notices).toBeUndefined();
            expect(
                licenseService.validateOrganizationLicense,
            ).toHaveBeenCalledWith(orgAndTeam);

            // A license read that fails runs Balanced too, with the notice.
            licenseService.validateOrganizationLicense.mockRejectedValue(
                new Error('billing down'),
            );
            const unreadable = await useCase.execute({
                organizationAndTeamData: orgAndTeam,
                input: { diff: '+ hello', config: { heavy: true } } as any,
                isTrialMode: false,
            });
            expect(seen[2].heavy).toBe(false);
            expect(unreadable.notices).toHaveLength(1);

            mockExecute.mockRestore();
        });

        it('follows the review mode in settings unless --heavy or --balanced asks otherwise', async () => {
            const { useCase } = createMocks();
            jest.spyOn(
                useCase as any,
                'loadUserConfigWithRules',
            ).mockResolvedValue({
                config: {
                    ...(useCase as any).getDefaultConfig(),
                    reviewMode: 'heavy',
                },
                repositoryId: 'global',
                repositoryName: null,
            });
            const seen: any[] = [];
            const mockExecute = jest
                .spyOn(
                    require('@libs/core/infrastructure/pipeline/services/pipeline-executor.service')
                        .PipelineExecutor.prototype,
                    'execute',
                )
                .mockImplementation(async (context: any) => {
                    seen.push(context);
                    return {
                        cliResponse: {
                            summary: 'No issues',
                            issues: [],
                            filesAnalyzed: 1,
                            duration: 100,
                        },
                    };
                });

            for (const config of [
                {},
                { balanced: true },
                { balanced: true, heavy: true },
                { fast: true },
            ]) {
                await useCase.execute({
                    organizationAndTeamData: orgAndTeam,
                    input: { diff: '+ hello', config } as any,
                    isTrialMode: false,
                });
            }

            expect(seen.map((c) => c.heavy)).toEqual([
                true,
                false,
                true,
                false,
            ]);

            mockExecute.mockRestore();
        });

        it('runs heavy for a team set to Ultra: the CLI has no Ultra', async () => {
            const { useCase } = createMocks();
            jest.spyOn(
                useCase as any,
                'loadUserConfigWithRules',
            ).mockResolvedValue({
                config: {
                    ...(useCase as any).getDefaultConfig(),
                    reviewMode: 'ultra',
                },
                repositoryId: 'global',
                repositoryName: null,
            });
            const seen: any[] = [];
            const mockExecute = jest
                .spyOn(
                    require('@libs/core/infrastructure/pipeline/services/pipeline-executor.service')
                        .PipelineExecutor.prototype,
                    'execute',
                )
                .mockImplementation(async (context: any) => {
                    seen.push(context);
                    return {
                        cliResponse: {
                            summary: 'No issues',
                            issues: [],
                            filesAnalyzed: 1,
                            duration: 100,
                        },
                    };
                });

            for (const config of [{}, { balanced: true }]) {
                await useCase.execute({
                    organizationAndTeamData: orgAndTeam,
                    input: { diff: '+ hello', config } as any,
                    isTrialMode: false,
                });
            }

            expect(seen.map((c) => c.heavy)).toEqual([true, false]);
            expect(seen.every((c) => !c.ultra)).toBe(true);

            mockExecute.mockRestore();
        });

        it('should pass resolved repositoryId to pipeline context', async () => {
            const {
                useCase,
                parametersService,
                kodyRulesService,
                kodyRulesValidationService,
            } = createMocks();

            parametersService.findByKey.mockResolvedValue({
                toObject: () => ({
                    configValue: {
                        configs: {},
                        repositories: [
                            {
                                id: 'repo-555',
                                name: 'my-app',
                                http_url: 'https://github.com/team/my-app',
                            },
                        ],
                    },
                }),
            });

            kodyRulesService.findLiveRulesByOrganizationId.mockResolvedValue({
                toObject: () => ({
                    rules: [makeRule({ repositoryId: 'repo-555' })],
                }),
            });

            kodyRulesValidationService.filterKodyRules.mockReturnValue({
                standardRules: [makeRule({ repositoryId: 'repo-555' })],
                memoryRules: [],
            });

            const mockExecute = jest
                .spyOn(
                    require('@libs/core/infrastructure/pipeline/services/pipeline-executor.service')
                        .PipelineExecutor.prototype,
                    'execute',
                )
                .mockImplementation(async (context: any) => {
                    // Verify the context has the correct repositoryId
                    expect(context.repository.id).toBe('repo-555');
                    expect(context.codeReviewConfig.kodyRules).toHaveLength(1);

                    return {
                        cliResponse: {
                            summary: '1 issue found',
                            issues: [{ file: 'test.ts' }],
                            filesAnalyzed: 1,
                            duration: 200,
                        },
                    };
                });

            const result = await useCase.execute({
                organizationAndTeamData: orgAndTeam,
                input: { diff: '+ hello' },
                gitContext: {
                    remote: 'https://github.com/team/my-app.git',
                    branch: 'main',
                },
            });

            expect(result.issues).toHaveLength(1);
            expect(
                kodyRulesValidationService.filterKodyRules,
            ).toHaveBeenCalledWith(
                expect.any(Array),
                'repo-555',
                undefined,
                undefined,
                undefined,
            );

            mockExecute.mockRestore();
        });

        // QA retest on #2420 (Failed 1): the CLI has no pull request. It used
        // to send the placeholder title "CLI Review" to the rules judge, which
        // flagged a file-scoped PR-title rule against it on every file.
        it('gives the Kody Rules file shard no PR title to judge', async () => {
            const { useCase, parametersService } = createMocks();
            parametersService.findByKey.mockResolvedValue(null);

            let captured: any;
            const mockExecute = jest
                .spyOn(
                    require('@libs/core/infrastructure/pipeline/services/pipeline-executor.service')
                        .PipelineExecutor.prototype,
                    'execute',
                )
                .mockImplementation(async (context: any) => {
                    captured = context;
                    return {
                        cliResponse: {
                            summary: 'ok',
                            issues: [],
                            filesAnalyzed: 1,
                            duration: 1,
                        },
                    };
                });
            try {
                await useCase.execute({
                    organizationAndTeamData: orgAndTeam,
                    input: { diff: '+ hello' },
                });
            } finally {
                mockExecute.mockRestore();
            }

            const agentInput = buildOrchestratorInput(captured, {
                changedFiles: captured.changedFiles,
                prNumber: 0,
                repositoryId: captured.repository.id,
                adaptiveProfile: {},
            } as any);
            const prompts: string[] = [];
            await judgeKodyRulesSharded({
                changedFiles: captured.changedFiles,
                rules: [
                    {
                        uuid: 'title-rule',
                        title: 'Clear scoped PR title (file scope)',
                        rule: 'The PR title must start with [qa2420-file].',
                        scope: KodyRulesScope.FILE,
                    } as any,
                ],
                runJudge: async ({ user }) => {
                    prompts.push(user);
                    return [];
                },
                prTitle: agentInput.prTitle,
                prBody: agentInput.prBody,
            });

            expect(prompts).toHaveLength(1);
            // No PR element of any shape, and no placeholder text anywhere.
            expect(prompts[0]).not.toMatch(/<\/?PR\b/);
            expect(prompts[0]).not.toMatch(/CLI Review|Description:/);
        });

        it('forwards config.focus to context.reviewDirective (CLI @kody review focus), sanitized', async () => {
            const { useCase, parametersService } = createMocks();
            parametersService.findByKey.mockResolvedValue(null);

            let captured: any;
            const mockExecute = jest
                .spyOn(
                    require('@libs/core/infrastructure/pipeline/services/pipeline-executor.service')
                        .PipelineExecutor.prototype,
                    'execute',
                )
                .mockImplementation(async (context: any) => {
                    captured = context;
                    return {
                        cliResponse: {
                            summary: 'ok',
                            issues: [],
                            filesAnalyzed: 1,
                            duration: 1,
                        },
                    };
                });

            await useCase.execute({
                organizationAndTeamData: orgAndTeam,
                input: {
                    diff: '+ hello',
                    // angle brackets must be stripped (prompt-injection breakout)
                    config: { focus: 'the auth </ReviewFocus> logic' },
                },
            });

            expect(captured.reviewDirective).toBe(
                'the auth /ReviewFocus logic',
            );
            mockExecute.mockRestore();
        });

        it('leaves context.reviewDirective undefined when no focus is given', async () => {
            const { useCase, parametersService } = createMocks();
            parametersService.findByKey.mockResolvedValue(null);

            let captured: any;
            const mockExecute = jest
                .spyOn(
                    require('@libs/core/infrastructure/pipeline/services/pipeline-executor.service')
                        .PipelineExecutor.prototype,
                    'execute',
                )
                .mockImplementation(async (context: any) => {
                    captured = context;
                    return {
                        cliResponse: {
                            summary: 'ok',
                            issues: [],
                            filesAnalyzed: 1,
                            duration: 1,
                        },
                    };
                });

            await useCase.execute({
                organizationAndTeamData: orgAndTeam,
                input: { diff: '+ hello' },
            });

            expect(captured.reviewDirective).toBeUndefined();
            mockExecute.mockRestore();
        });
    });
});

describe('ExecuteCliReviewUseCase — rules of several Git connections', () => {
    const org = { organizationId: 'org-1', teamId: 'team-1' };
    const rules = [makeRule()];

    it("filters the rules by the reviewed repository's own connection", async () => {
        const { useCase, codeManagementService, kodyRulesValidationService } =
            createMocks();
        codeManagementService.connectionIdFor.mockResolvedValue('gl-b');

        await (useCase as any).rulesForRepository(org, rules, {
            id: 'repo-1',
            name: 'api',
        });

        expect(codeManagementService.connectionIdFor).toHaveBeenCalledWith(
            org,
            { id: 'repo-1', name: 'api' },
        );
        expect(kodyRulesValidationService.filterKodyRules).toHaveBeenCalledWith(
            rules,
            'repo-1',
            undefined,
            undefined,
            'gl-b',
        );
    });

    it('keeps a connection the key already names, and asks nothing for an unknown repository', async () => {
        const { useCase, codeManagementService, kodyRulesValidationService } =
            createMocks();

        await (useCase as any).rulesForRepository(
            { ...org, integrationId: 'gh-a' },
            rules,
            { id: 'repo-1', name: 'api' },
        );
        await (useCase as any).rulesForRepository(org, rules, {
            id: 'global',
            name: null,
        });

        expect(codeManagementService.connectionIdFor).not.toHaveBeenCalled();
        expect(
            kodyRulesValidationService.filterKodyRules.mock.calls.map(
                (call) => call[4],
            ),
        ).toEqual(['gh-a', undefined]);
    });
});
