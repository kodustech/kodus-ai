import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import { PipelineExecutor } from '@libs/core/infrastructure/pipeline/services/pipeline-executor.service';
import { AzureLabelReadError } from '@libs/core/infrastructure/http/azure-label-read.error';
import {
    customAgentPrConditionSkipReason,
    selectCustomAgents,
} from '@libs/code-review/infrastructure/agents/custom-agents/custom-agent-scope';
import { PlatformType } from '@libs/core/domain/enums';
import { Test, TestingModule } from '@nestjs/testing';
import { ValidateConfigStage } from './validate-config.stage';
import { prRiskDescriptionKey } from '@libs/code-review/domain/risk/risk-configuration';
import { AUTOMATION_EXECUTION_SERVICE_TOKEN } from '@libs/automation/domain/automationExecution/contracts/automation-execution.service';
import { ORGANIZATION_PARAMETERS_SERVICE_TOKEN } from '@libs/organization/domain/organizationParameters/contracts/organizationParameters.service.contract';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import { CodeReviewPipelineContext } from '../context/code-review-pipeline.context';
import { ignoredFilesForCustomAgents } from '@libs/code-review/infrastructure/agents/custom-agents/custom-agent-scope';
import {
    CUSTOM_AGENTS_BETA_REQUIRED,
    CUSTOM_AGENTS_PLAN_REQUIRED,
} from '@libs/code-review/infrastructure/agents/custom-agents/custom-agents-plan';
import { environment } from '@libs/ee/configs/environment';
import { LICENSE_SERVICE_TOKEN } from '@libs/ee/license/interfaces/license.interface';
import { UltraReviewGate } from '@libs/ee/ultra-review/ultra-review-gate';
import { PermissionValidationService } from '@libs/ee/shared/services/permissionValidation.service';
import { KODUS_CREDITS_EXHAUSTED_COMMENT } from '@libs/core/infrastructure/pipeline/constants/pipeline-comments.const';
import { SkipReason } from '../constants/skip-reason';

// Custom agents read the install's mode. Pinned to Cloud here, as CI runs;
// the self-hosted cases below switch it.
jest.mock('@libs/ee/configs/environment', () => {
    const actual = jest.requireActual('@libs/ee/configs/environment');
    return {
        ...actual,
        environment: { ...actual.environment, API_CLOUD_MODE: true },
    };
});

describe('ValidateConfigStage — v2 routing', () => {
    let stage: ValidateConfigStage;
    let mockAutomationExecutionService: any;
    let mockOrganizationParametersService: any;
    let mockCodeManagementService: any;
    let validateOrganizationLicense: jest.Mock;
    let ultraEnabled: jest.Mock;

    const TEAMS = {
        valid: true,
        subscriptionStatus: 'active',
        planType: 'teams_byok_monthly',
    };
    const FREE_BYOK = {
        valid: true,
        subscriptionStatus: 'active',
        planType: 'free_byok',
    };

    const buildContext = (
        byokModel: string | undefined,
        byokModelId?: string | undefined,
    ): CodeReviewPipelineContext =>
        ({
            origin: 'command',
            platformType: 'github',
            teamAutomationId: 'team-automation-id',
            // Whoever asks by command here can write; the refusals set it.
            requestedReviewModeAccess: 'write',
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            repository: { id: 'repo-1', name: 'repo' },
            pullRequest: {
                number: 1,
                title: 'feat: something',
                isDraft: false,
                base: { ref: 'main' },
                head: { ref: 'feature' },
            },
            codeReviewConfig: {
                automatedReviewActive: true,
                ignoredTitleKeywords: [],
                baseBranches: [],
                runOnDraft: true,
                byokModel,
                byokModelId,
            },
        }) as unknown as CodeReviewPipelineContext;

    // openai gpt-* → structuredOutput json_schema (eligible for codeReview);
    // anthropic claude-* → structuredOutput none (NOT eligible).
    const v2 = (routing: any, models?: any[], credentials?: any[]) => ({
        version: 2,
        credentials: credentials ?? [
            { id: 'c-oa', provider: 'openai', apiKey: 'enc-oa' },
        ],
        models: models ?? [
            { id: 'm-A', credentialId: 'c-oa', model: 'gpt-4o' },
            { id: 'm-B', credentialId: 'c-oa', model: 'gpt-5-mini' },
        ],
        routing,
    });

    beforeEach(async () => {
        mockAutomationExecutionService = {
            findLatestExecutionByFilters: jest.fn().mockResolvedValue(null),
        };
        mockOrganizationParametersService = { findByKey: jest.fn() };
        mockCodeManagementService = {
            // The platform returns the comment it posted.
            createSingleIssueComment: jest
                .fn()
                .mockResolvedValue({ id: 'comment-1' }),
            createIssueComment: jest.fn().mockResolvedValue({}),
        };
        validateOrganizationLicense = jest.fn().mockResolvedValue(TEAMS);
        ultraEnabled = jest.fn().mockResolvedValue(true);

        const module: TestingModule = await Test.createTestingModule({
            providers: [
                ValidateConfigStage,
                {
                    provide: LICENSE_SERVICE_TOKEN,
                    useValue: { validateOrganizationLicense },
                },
                {
                    provide: UltraReviewGate,
                    useValue: { isEnabledFor: ultraEnabled },
                },
                {
                    provide: AUTOMATION_EXECUTION_SERVICE_TOKEN,
                    useValue: mockAutomationExecutionService,
                },
                {
                    provide: ORGANIZATION_PARAMETERS_SERVICE_TOKEN,
                    useValue: mockOrganizationParametersService,
                },
                {
                    provide: PermissionValidationService,
                    useValue: {
                        gateKodusCreditsForSlot: jest
                            .fn()
                            .mockResolvedValue(null),
                    },
                },
                {
                    provide: CodeManagementService,
                    useValue: mockCodeManagementService,
                },
            ],
        }).compile();

        stage = module.get<ValidateConfigStage>(ValidateConfigStage);
    });

    it('keeps model routing and marks labels unavailable in the next stage after Azure retries', async () => {
        mockOrganizationParametersService.findByKey.mockResolvedValue({
            configValue: v2({
                taskOverrides: { codeReview: 'm-B' },
                defaultModelId: 'm-A',
            }),
        });
        mockCodeManagementService.getPullRequest = jest
            .fn()
            .mockRejectedValue(new AzureLabelReadError());
        const context = buildContext(undefined);
        context.statusInfo = { status: AutomationStatus.IN_PROGRESS };
        context.platformType = PlatformType.AZURE_REPOS;
        context.codeReviewConfig.customAgents = [
            {
                id: 'triage',
                name: 'Triage',
                enabled: true,
                prConditions: [
                    { field: 'label', operator: 'is-one-of', values: ['bug'] },
                ],
            },
        ] as any;
        const next = jest.fn(async (ctx: CodeReviewPipelineContext) => ctx);
        const result =
            await new PipelineExecutor<CodeReviewPipelineContext>().execute(
                context,
                [
                    stage,
                    {
                        stageName: 'Next',
                        visibility: stage.visibility,
                        execute: next,
                    },
                ],
            );
        expect(mockCodeManagementService.getPullRequest).toHaveBeenCalledTimes(
            2,
        );
        expect(result.errors ?? []).toEqual([]);
        expect(next).toHaveBeenCalledTimes(1);
        const [received] = next.mock.calls[0];
        expect(received.codeReviewConfig.resolvedModelSlot?.model).toBe(
            'gpt-5-mini',
        );
        expect(received.pullRequest.labelsUnavailable).toBe(true);
        expect(
            customAgentPrConditionSkipReason(
                received.codeReviewConfig.customAgents[0],
                received.pullRequest,
            ),
        ).toBe('condition 1: label lookup unavailable');
    });

    it('routes the codeReview task to the taskOverride model (ciphertext preserved)', async () => {
        mockOrganizationParametersService.findByKey.mockResolvedValue({
            configValue: v2({
                taskOverrides: { codeReview: 'm-B' },
                defaultModelId: 'm-A',
            }),
        });

        const result = await stage.execute(buildContext(undefined));

        expect(result.codeReviewConfig.byokConfig?.model).toBe('gpt-5-mini');
        expect(result.codeReviewConfig.byokConfig?.provider).toBe('openai');
        // Slot carries ciphertext verbatim — the resolver never decrypts.
        expect(result.codeReviewConfig.byokConfig?.apiKey).toBe('enc-oa');
    });

    it.each([
        [true, undefined, true, 'gpt-5-mini'],
        [false, undefined, false, 'gpt-4o'],
        [true, 'balanced', false, 'gpt-4o'],
        [false, 'heavy', true, 'gpt-5-mini'],
    ] as const)(
        'routes shared risk=%s with requested=%s to the effective mode and model',
        async (riskIdentified, requestedReviewMode, heavy, model) => {
            mockOrganizationParametersService.findByKey.mockResolvedValue({
                configValue: v2({
                    taskOverrides: { codeReviewHeavy: 'm-B' },
                    defaultModelId: 'm-A',
                }),
            });
            const ctx = buildContext(undefined);
            ctx.codeReviewConfig.riskAssessmentActive = true;
            ctx.pullRequest.head.sha = 'head';
            ctx.pullRequest.base.sha = 'base';
            const early = await stage.execute(ctx);
            expect(early.codeReviewConfig.resolvedModelSlot).toBeUndefined();
            const result = await stage.resolveReviewRouting({
                ...early,
                requestedReviewMode,
                riskAssessment: {
                    status: 'assessed',
                    riskIdentified,
                    reason: 'Evidence.',
                    snapshot: {
                        organizationId: 'org-1',
                        repositoryId: 'repo-1',
                        prNumber: 1,
                        baseSha: 'base',
                        headSha: ctx.pullRequest.head.sha,
                        assessmentKey: 'key',
                        descriptionKey: prRiskDescriptionKey(ctx.pullRequest),
                    },
                },
            });
            expect(result.heavy).toBe(heavy);
            expect(result.reviewRoutingReason).toBe(
                requestedReviewMode
                    ? 'requested'
                    : riskIdentified
                      ? 'risk-found'
                      : 'no-risk-found',
            );
            expect(result.codeReviewConfig.resolvedModelSlot?.model).toBe(
                model,
            );
            if (riskIdentified && !requestedReviewMode) {
                const stale = await stage.resolveReviewRouting({
                    ...result,
                    pullRequest: {
                        ...result.pullRequest,
                        base: { ...result.pullRequest.base, sha: 'new-base' },
                    },
                });
                expect(stale.heavy).toBe(false);
                expect(stale.reviewRoutingReason).toBe('risk-unavailable');
            }
        },
    );

    it('runs heavy on the Heavy model when the repository is set to Heavy, unless --balanced asks otherwise', async () => {
        mockOrganizationParametersService.findByKey.mockResolvedValue({
            configValue: v2({
                taskOverrides: { codeReviewHeavy: 'm-B' },
                defaultModelId: 'm-A',
            }),
        });
        const setToHeavy = (requestedReviewMode?: 'balanced' | 'heavy') => {
            const context = buildContext(undefined);
            (context.codeReviewConfig as any).reviewMode = 'heavy';
            return { ...context, requestedReviewMode };
        };

        const heavy = await stage.execute(setToHeavy());
        expect(heavy.heavy).toBe(true);
        expect(heavy.codeReviewConfig.byokConfig?.model).toBe('gpt-5-mini');

        const balanced = await stage.execute(setToHeavy('balanced'));
        expect(balanced.heavy).toBe(false);
        expect(balanced.codeReviewConfig.byokConfig?.model).toBe('gpt-4o');
    });

    it('runs heavy when --heavy asks for it on a Balanced repository', async () => {
        mockOrganizationParametersService.findByKey.mockResolvedValue({
            configValue: v2({ defaultModelId: 'm-A' }),
        });

        const result = await stage.execute({
            ...buildContext(undefined),
            requestedReviewMode: 'heavy',
        });

        expect(result.heavy).toBe(true);
    });

    describe('heavy mode on a plan that is not Teams or Enterprise', () => {
        beforeEach(() => {
            mockOrganizationParametersService.findByKey.mockResolvedValue({
                configValue: v2({
                    taskOverrides: { codeReviewHeavy: 'm-B' },
                    defaultModelId: 'm-A',
                }),
            });
        });

        it('runs Balanced on the Balanced model when --heavy asks, and says why on the PR', async () => {
            validateOrganizationLicense.mockResolvedValue(FREE_BYOK);

            const result = await stage.execute({
                ...buildContext(undefined),
                requestedReviewMode: 'heavy',
            });

            expect(result.heavy).toBe(false);
            expect(result.codeReviewConfig.byokConfig?.model).toBe('gpt-4o');
            expect(result.statusInfo?.status).not.toBe('skipped');
            expect(
                mockCodeManagementService.createSingleIssueComment,
            ).toHaveBeenCalledWith(
                expect.objectContaining({
                    prNumber: 1,
                    body: expect.stringContaining(
                        'Heavy mode is available on the Teams and Enterprise plans',
                    ),
                }),
            );
        });

        it('runs Balanced without a comment when the settings ask for heavy', async () => {
            validateOrganizationLicense.mockResolvedValue(FREE_BYOK);
            const context = buildContext(undefined);
            (context.codeReviewConfig as any).reviewMode = 'heavy';

            const result = await stage.execute(context);

            expect(result.heavy).toBe(false);
            expect(result.codeReviewConfig.byokConfig?.model).toBe('gpt-4o');
            expect(
                mockCodeManagementService.createSingleIssueComment,
            ).not.toHaveBeenCalled();
        });

        it('runs Balanced when the plan cannot be read', async () => {
            validateOrganizationLicense.mockRejectedValue(
                new Error('billing down'),
            );

            const result = await stage.execute({
                ...buildContext(undefined),
                requestedReviewMode: 'heavy',
            });

            expect(result.heavy).toBe(false);
        });

        it('does not read the plan for a Balanced review', async () => {
            await stage.execute(buildContext(undefined));

            expect(validateOrganizationLicense).not.toHaveBeenCalled();
        });
    });

    describe('ultra', () => {
        const trioConfig = (ultraModelIds = ['m-C', 'm-A', 'm-B']) =>
            v2(
                {
                    defaultModelId: 'm-A',
                    fallbackModelId: 'm-D',
                    ultraModelIds,
                },
                [
                    { id: 'm-A', credentialId: 'c-oa', model: 'gpt-4o' },
                    { id: 'm-B', credentialId: 'c-oa', model: 'gpt-5-mini' },
                    { id: 'm-C', credentialId: 'c-oa', model: 'gpt-6.1-sol' },
                    { id: 'm-D', credentialId: 'c-oa', model: 'gpt-6-luna' },
                ],
            );
        const ultraContext = (
            requestedReviewMode?: 'ultra',
            extra: Record<string, unknown> = {},
        ) => {
            const context = buildContext(undefined);
            if (!requestedReviewMode) {
                (context.codeReviewConfig as any).reviewMode = 'ultra';
                // A push: the settings ask for Ultra, no command does.
                (context as any).origin = 'github';
            }
            return { ...context, requestedReviewMode, ...extra } as any;
        };
        const comment = () =>
            mockCodeManagementService.createSingleIssueComment.mock
                .calls[0]?.[0]?.body as string | undefined;

        it('runs Ultra on the three models in order, each without a per-call fallback, and the review slot on the codeReview model', async () => {
            mockOrganizationParametersService.findByKey.mockResolvedValue({
                configValue: trioConfig(),
            });

            const result = await stage.execute(ultraContext('ultra'));

            expect(result.statusInfo?.status).not.toBe('skipped');
            expect(result.heavy).toBe(false);
            expect(
                result.ultra?.models.map((m) => [m.position, m.slot.model]),
            ).toEqual([
                [1, 'gpt-6.1-sol'],
                [2, 'gpt-4o'],
                [3, 'gpt-5-mini'],
            ]);
            expect(result.ultra?.models.every((m) => !m.slot.fallback)).toBe(
                true,
            );
            expect(result.ultra?.fallback?.slot.model).toBe('gpt-6-luna');
            expect(result.ultra?.mergeModel.slot.model).toBe('gpt-6.1-sol');
            expect(result.codeReviewConfig.byokConfig?.model).toBe('gpt-4o');
            expect(comment()).toBeUndefined();
        });

        it.each([
            ['--ultra', 'ultra' as const, 'requested'],
            ['the settings', undefined, 'default'],
        ])(
            'an Ultra review asked by %s records why it routed there',
            async (_, requested, reason) => {
                mockOrganizationParametersService.findByKey.mockResolvedValue({
                    configValue: trioConfig(),
                });

                const result = await stage.execute(ultraContext(requested));

                expect(result.ultra).toBeDefined();
                expect(result.reviewRoutingReason).toBe(reason);
            },
        );

        it.each([
            ['--ultra', 'ultra' as const],
            ['the settings', undefined],
        ])(
            'outside the Ultra alpha, Ultra asked by %s runs no review, says why and reads no plan',
            async (_, requested) => {
                ultraEnabled.mockResolvedValue(false);
                mockOrganizationParametersService.findByKey.mockResolvedValue({
                    configValue: trioConfig(),
                });
                mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                    null,
                );

                const result = await stage.execute(ultraContext(requested));

                expect(ultraEnabled).toHaveBeenCalledWith(
                    result.organizationAndTeamData.organizationId,
                );
                expect(result.ultra).toBeUndefined();
                expect(result.statusInfo?.status).toBe('skipped');
                expect(comment()).toContain(
                    'Ultra review is not available for this organization yet',
                );
                expect(validateOrganizationLicense).not.toHaveBeenCalled();
            },
        );

        it("runs Ultra on a trial with three of the team's own models", async () => {
            validateOrganizationLicense.mockResolvedValue({
                valid: true,
                subscriptionStatus: 'trial',
                planType: 'teams_managed',
            });
            mockOrganizationParametersService.findByKey.mockResolvedValue({
                configValue: trioConfig(),
            });
            const result = await stage.execute(ultraContext('ultra'));
            expect(result.ultra?.models).toHaveLength(3);
        });

        it('on free, runs no review for --ultra and says why on the PR', async () => {
            validateOrganizationLicense.mockResolvedValue(FREE_BYOK);
            mockOrganizationParametersService.findByKey.mockResolvedValue({
                configValue: trioConfig(),
            });

            const result = await stage.execute(ultraContext('ultra'));

            expect(result.ultra).toBeUndefined();
            expect(result.statusInfo?.status).toBe('skipped');
            expect(comment()).toContain(
                'Ultra review is available on the Teams and Enterprise plans',
            );
            expect(comment()).toContain('was not reviewed');
        });

        it.each([
            [
                'the license service is unreachable',
                { valid: false, unavailable: true },
            ],
            ['the plan read throws', new Error('billing down')],
        ])(
            'when %s, runs no review for --ultra and says the plan could not be read, not that it lacks Ultra',
            async (_, outcome) => {
                if (outcome instanceof Error)
                    validateOrganizationLicense.mockRejectedValue(outcome);
                else validateOrganizationLicense.mockResolvedValue(outcome);
                mockOrganizationParametersService.findByKey.mockResolvedValue({
                    configValue: trioConfig(),
                });

                const result = await stage.execute(ultraContext('ultra'));

                expect(result.ultra).toBeUndefined();
                expect(result.statusInfo?.status).toBe('skipped');
                expect(comment()).toContain(
                    "Kody could not read this organization's plan just now",
                );
                expect(comment()).not.toContain('is not on one');
            },
        );

        it('a trio still set after the trial ended runs nothing; the PR is told once, on the first review skipped for it', async () => {
            validateOrganizationLicense.mockResolvedValue(FREE_BYOK);
            mockOrganizationParametersService.findByKey.mockResolvedValue({
                configValue: trioConfig(),
            });
            // Production always carries the CURRENT execution here; it says
            // nothing about earlier reviews of the PR.
            const current = {
                pipelineMetadata: { lastExecution: { uuid: 'now' } },
            };
            mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                null,
            );

            const first = await stage.execute(ultraContext(undefined, current));
            expect(first.statusInfo?.status).toBe('skipped');
            expect(comment()).toContain('Ultra review is available');
            expect(
                mockAutomationExecutionService.findLatestExecutionByFilters,
            ).toHaveBeenCalledWith(
                expect.objectContaining({
                    status: 'skipped',
                    errorMessage: first.statusInfo?.message,
                    pullRequestNumber: 1,
                }),
                { rethrow: true },
            );

            mockCodeManagementService.createSingleIssueComment.mockClear();
            mockAutomationExecutionService.findLatestExecutionByFilters.mockImplementation(
                async (filters: any) =>
                    filters?.errorMessage ? { uuid: 'earlier-skip' } : null,
            );
            const later = await stage.execute(ultraContext(undefined, current));
            expect(later.statusInfo?.status).toBe('skipped');
            expect(
                mockCodeManagementService.createSingleIssueComment,
            ).not.toHaveBeenCalled();
            mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                null,
            );
        });

        it('--ultra is always answered, even after an earlier skip for the same reason', async () => {
            validateOrganizationLicense.mockResolvedValue(FREE_BYOK);
            mockOrganizationParametersService.findByKey.mockResolvedValue({
                configValue: trioConfig(),
            });
            mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                { uuid: 'earlier-skip' },
            );
            await stage.execute(ultraContext('ultra'));
            expect(comment()).toContain('Ultra review is available');
            mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                null,
            );
        });

        it('with fewer than three own models, runs no review and says how many there are', async () => {
            mockOrganizationParametersService.findByKey.mockResolvedValue({
                configValue: v2({ defaultModelId: 'm-A' }),
            });

            const result = await stage.execute(ultraContext('ultra'));

            expect(result.statusInfo?.status).toBe('skipped');
            expect(comment()).toContain('this organization has 2 configured');
        });

        it('a model on Kodus credits with none left counts as unavailable, so the fallback takes its place', async () => {
            const gate = (stage as any).permissionValidationService
                .gateKodusCreditsForSlot as jest.Mock;
            gate.mockImplementation(async (slot: any) =>
                slot?.model === 'gpt-5-mini' ? { allowed: false } : null,
            );
            mockOrganizationParametersService.findByKey.mockResolvedValue({
                configValue: trioConfig(),
            });

            const result = await stage.execute(ultraContext('ultra'));

            expect(result.ultra?.models.map((m) => m.slot.model)).toEqual([
                'gpt-6.1-sol',
                'gpt-4o',
            ]);
            expect(result.ultra?.unavailable).toEqual([
                expect.objectContaining({
                    position: 3,
                    reason: 'Its Kodus credits are exhausted.',
                }),
            ]);
            gate.mockResolvedValue(null);
        });

        it('settings asking for it on a draft skip as any draft does, and the PR is told once it is ready', async () => {
            validateOrganizationLicense.mockResolvedValue(FREE_BYOK);
            mockOrganizationParametersService.findByKey.mockResolvedValue({
                configValue: trioConfig(),
            });
            // Nothing was recorded as told: the draft skip carried its own reason.
            mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                null,
            );
            const cadence = jest
                .spyOn(stage as any, 'evaluateReviewCadence')
                .mockResolvedValueOnce({
                    shouldProcess: false,
                    reason: 'Pull request is a draft',
                    reasonKey: SkipReason.DRAFT,
                    shouldSaveSkipped: false,
                });

            const draft = await stage.execute(ultraContext());
            expect(draft.statusInfo).toMatchObject({
                status: 'skipped',
                message: 'Pull request is a draft',
                reasonKey: SkipReason.DRAFT,
            });
            expect(
                mockCodeManagementService.createSingleIssueComment,
            ).not.toHaveBeenCalled();

            const ready = await stage.execute(ultraContext());
            expect(ready.statusInfo?.message).toContain(
                'Ultra review is available',
            );
            expect(comment()).toContain('Ultra review is available');
            cadence.mockRestore();
        });

        it('an unreadable record of earlier skips posts nothing: the review skips on the config error', async () => {
            validateOrganizationLicense.mockResolvedValue(FREE_BYOK);
            mockOrganizationParametersService.findByKey.mockResolvedValue({
                configValue: trioConfig(),
            });
            mockAutomationExecutionService.findLatestExecutionByFilters.mockRejectedValueOnce(
                new Error('connection reset'),
            );

            const result = await stage.execute(ultraContext());

            expect(result.statusInfo?.status).toBe('skipped');
            expect(result.statusInfo?.message).not.toContain('Ultra review');
            expect(
                mockCodeManagementService.createSingleIssueComment,
            ).not.toHaveBeenCalled();
        });

        it('the earlier-skips read asks the store to throw, not to read a failure as none', async () => {
            validateOrganizationLicense.mockResolvedValue(FREE_BYOK);
            mockOrganizationParametersService.findByKey.mockResolvedValue({
                configValue: trioConfig(),
            });
            await stage.execute(ultraContext());
            expect(
                mockAutomationExecutionService.findLatestExecutionByFilters,
            ).toHaveBeenCalledWith(expect.anything(), { rethrow: true });
        });

        it('a refusal the platform did not take is not recorded as told: the next review tries again', async () => {
            validateOrganizationLicense.mockResolvedValue(FREE_BYOK);
            mockOrganizationParametersService.findByKey.mockResolvedValue({
                configValue: trioConfig(),
            });
            mockCodeManagementService.createSingleIssueComment.mockResolvedValueOnce(
                null,
            );

            const result = await stage.execute(ultraContext());

            expect(result.statusInfo?.status).toBe('skipped');
            expect(result.statusInfo?.message).toContain('could not post why');
        });

        it('a command refusal the platform did not take is not recorded as told either', async () => {
            validateOrganizationLicense.mockResolvedValue(FREE_BYOK);
            mockOrganizationParametersService.findByKey.mockResolvedValue({
                configValue: trioConfig(),
            });
            mockCodeManagementService.createSingleIssueComment.mockResolvedValueOnce(
                null,
            );

            const result = await stage.execute(ultraContext('ultra'));

            expect(result.statusInfo?.message).toContain('could not post why');
            // The usual skip reaction still shows on the PR.
            expect(result.pipelineMetadata?.notificationHandled).toBe(false);
        });

        it('a plain start-review on settings that ask for Ultra is always answered', async () => {
            validateOrganizationLicense.mockResolvedValue(FREE_BYOK);
            mockOrganizationParametersService.findByKey.mockResolvedValue({
                configValue: trioConfig(),
            });
            mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                { uuid: 'earlier-skip' },
            );

            await stage.execute(ultraContext(undefined, { origin: 'command' }));

            expect(comment()).toContain('Ultra review is available');
            mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                null,
            );
        });

        it('a fallback on Kodus credits with none left is not used', async () => {
            const gate = (stage as any).permissionValidationService
                .gateKodusCreditsForSlot as jest.Mock;
            gate.mockImplementation(async (slot: any) =>
                slot?.model === 'gpt-6-luna' ? { allowed: false } : null,
            );
            mockOrganizationParametersService.findByKey.mockResolvedValue({
                configValue: trioConfig(),
            });

            const result = await stage.execute(ultraContext('ultra'));

            expect(result.ultra?.models).toHaveLength(3);
            expect(result.ultra?.fallback).toBeUndefined();
            gate.mockResolvedValue(null);
        });

        it('with the three and the fallback out of credits, skips as Balanced does, with the credits comment', async () => {
            const gate = (stage as any).permissionValidationService
                .gateKodusCreditsForSlot as jest.Mock;
            gate.mockResolvedValue({ allowed: false });
            mockOrganizationParametersService.findByKey.mockResolvedValue({
                configValue: trioConfig(),
            });

            const result = await stage.execute(ultraContext('ultra'));

            expect(result.statusInfo?.status).toBe('skipped');
            expect(result.ultra).toBeUndefined();
            expect(
                mockCodeManagementService.createIssueComment,
            ).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: `${KODUS_CREDITS_EXHAUSTED_COMMENT}\n\n<!-- kody-codereview -->`,
                }),
            );
            gate.mockResolvedValue(null);
        });

        it('with every Ultra model out of credits, opens the credits comment with the chip on Bitbucket', async () => {
            const gate = (stage as any).permissionValidationService
                .gateKodusCreditsForSlot as jest.Mock;
            gate.mockResolvedValue({ allowed: false });
            mockOrganizationParametersService.findByKey.mockResolvedValue({
                configValue: trioConfig(),
            });

            await stage.execute(
                ultraContext('ultra', { platformType: PlatformType.BITBUCKET }),
            );

            const body = mockCodeManagementService.createIssueComment.mock
                .calls[0][0].body as string;
            expect(body.startsWith('`kody|code-review`\n\n## ')).toBe(true);
            expect(body).not.toContain('<!--');
            gate.mockResolvedValue(null);
        });

        it('a credits comment the platform refused leaves the notification to the usual skip', async () => {
            const gate = (stage as any).permissionValidationService
                .gateKodusCreditsForSlot as jest.Mock;
            gate.mockResolvedValue({ allowed: false });
            mockOrganizationParametersService.findByKey.mockResolvedValue({
                configValue: trioConfig(),
            });
            mockCodeManagementService.createIssueComment.mockResolvedValueOnce(
                null,
            );

            const result = await stage.execute(ultraContext('ultra'));

            expect(result.statusInfo?.status).toBe('skipped');
            expect(result.pipelineMetadata?.notificationHandled).toBeFalsy();
            gate.mockResolvedValue(null);
        });

        it('a credits comment that threw leaves the notification to the usual skip', async () => {
            const gate = (stage as any).permissionValidationService
                .gateKodusCreditsForSlot as jest.Mock;
            gate.mockResolvedValue({ allowed: false });
            mockOrganizationParametersService.findByKey.mockResolvedValue({
                configValue: trioConfig(),
            });
            mockCodeManagementService.createIssueComment.mockRejectedValueOnce({
                status: 404,
            });

            const result = await stage.execute(ultraContext('ultra'));

            expect(result.statusInfo?.status).toBe('skipped');
            expect(result.pipelineMetadata?.notificationHandled).toBeFalsy();
            gate.mockResolvedValue(null);
        });

        it('with the three out of credits, the merge runs on the fallback', async () => {
            const gate = (stage as any).permissionValidationService
                .gateKodusCreditsForSlot as jest.Mock;
            gate.mockImplementation(async (slot: any) =>
                slot?.model === 'gpt-6-luna' ? null : { allowed: false },
            );
            mockOrganizationParametersService.findByKey.mockResolvedValue({
                configValue: trioConfig(),
            });

            const result = await stage.execute(ultraContext('ultra'));

            expect(result.ultra?.models).toEqual([]);
            expect(result.ultra?.mergeModel.slot.model).toBe('gpt-6-luna');
            gate.mockResolvedValue(null);
        });

        it("Kody Rules and the summary run on the org's default model, not a repository's override", async () => {
            mockOrganizationParametersService.findByKey.mockResolvedValue({
                configValue: trioConfig(),
            });
            const context = ultraContext('ultra');
            context.codeReviewConfig.byokModelId = 'm-B';

            const result = await stage.execute(context);

            expect(result.codeReviewConfig.resolvedModelSlot?.model).toBe(
                'gpt-4o',
            );
        });

        it('@kody -v runs its one custom agent, not Ultra', async () => {
            mockOrganizationParametersService.findByKey.mockResolvedValue({
                configValue: trioConfig(),
            });
            const result = await stage.resolveReviewRouting(
                ultraContext(undefined, { onlyCustomAgent: 'audit' }),
            );
            expect(result.ultra).toBeUndefined();
        });
    });

    it('does not crash when there is no BYOK config', async () => {
        mockOrganizationParametersService.findByKey.mockResolvedValue(null);

        const result = await stage.execute(buildContext('gpt-5-mini'));

        expect(result.codeReviewConfig.byokConfig).toBeUndefined();
        expect(result.statusInfo?.status).not.toBe('skipped');
    });

    it('lets byokModelId (id) win over the legacy byokModel NAME', async () => {
        mockOrganizationParametersService.findByKey.mockResolvedValue({
            configValue: v2({ defaultModelId: 'm-A' }),
        });

        // id 'm-B' (→ gpt-5-mini) wins over the NAME 'gpt-4o'.
        const result = await stage.execute(buildContext('gpt-4o', 'm-B'));

        expect(result.codeReviewConfig.byokConfig?.model).toBe('gpt-5-mini');
        expect(result.codeReviewConfig.byokConfig?.apiKey).toBe('enc-oa');
    });

    it('W1: a legacy byokModel NAME override still resolves on a config', async () => {
        mockOrganizationParametersService.findByKey.mockResolvedValue({
            configValue: v2({ defaultModelId: 'm-A' }),
        });

        // 'gpt-5-mini' is a model NAME, not a models[] id → applied onto the
        // chosen slot (default m-A, openai credential).
        const result = await stage.execute(buildContext('gpt-5-mini'));

        expect(result.codeReviewConfig.byokConfig?.model).toBe('gpt-5-mini');
        expect(result.codeReviewConfig.byokConfig?.apiKey).toBe('enc-oa');
    });

    it('resolves the main slot and carries routing.fallbackModelId as the runtime failover', async () => {
        mockOrganizationParametersService.findByKey.mockResolvedValue({
            configValue: v2({
                defaultModelId: 'm-A',
                fallbackModelId: 'm-B',
            }),
        });

        const result = await stage.execute(buildContext(undefined));

        // Primary = the routed default; the org's fallback rides on `.fallback`
        // (stamped by resolveTaskSlot) so LLM.run can cascade primary→fallback at
        // runtime. The fallback slot is flagged usedFallback for the span.
        expect(result.codeReviewConfig.byokConfig?.model).toBe('gpt-4o');
        const fallback = (
            result.codeReviewConfig.byokConfig as {
                fallback?: { model?: string; usedFallback?: boolean };
            }
        )?.fallback;
        expect(fallback?.model).toBe('gpt-5-mini');
        expect(fallback?.usedFallback).toBe(true);
    });

    it('degrades to the env/managed default (byokConfig undefined) on a BLOCKED verdict', async () => {
        mockOrganizationParametersService.findByKey.mockResolvedValue({
            // Model on an UNREGISTERED provider → no candidate qualifies →
            // BLOCKED. (The capability gate no longer blocks anything for
            // codeReview since every provider does native tool calling, so an
            // unregistered provider is the stable way to exercise the degrade.)
            configValue: v2(
                { defaultModelId: 'm-X' },
                [{ id: 'm-X', credentialId: 'c-x', model: 'some-model' }],
                [
                    {
                        id: 'c-x',
                        provider: 'not_a_real_provider',
                        apiKey: 'enc-x',
                    },
                ],
            ),
        });

        const result = await stage.execute(buildContext(undefined));

        expect(result.codeReviewConfig.byokConfig).toBeUndefined();
    });

    describe('review modes turned off for commands', () => {
        const byKey = (commandModes: unknown) =>
            mockOrganizationParametersService.findByKey.mockImplementation(
                async (key: string) =>
                    key === 'review_command_modes_config'
                        ? commandModes === undefined
                            ? null
                            : { configValue: commandModes }
                        : {
                              configValue: v2(
                                  {
                                      defaultModelId: 'm-A',
                                      ultraModelIds: ['m-A', 'm-B', 'm-C'],
                                  },
                                  [
                                      {
                                          id: 'm-A',
                                          credentialId: 'c-oa',
                                          model: 'gpt-4o',
                                      },
                                      {
                                          id: 'm-B',
                                          credentialId: 'c-oa',
                                          model: 'gpt-5-mini',
                                      },
                                      {
                                          id: 'm-C',
                                          credentialId: 'c-oa',
                                          model: 'gpt-6.1-sol',
                                      },
                                  ],
                              ),
                          },
            );
        const run = (
            requestedReviewMode?: 'heavy' | 'ultra' | 'balanced',
            reviewMode?: string,
            // null: not read, as from a job enqueued before the check.
            requestedReviewModeAccess:
                'write' | 'none' | 'unknown' | null = 'write',
        ) => {
            const context = buildContext(undefined) as any;
            if (reviewMode) context.codeReviewConfig.reviewMode = reviewMode;
            if (!requestedReviewMode) context.origin = 'github';
            return stage.execute({
                ...context,
                requestedReviewMode,
                requestedReviewModeAccess:
                    requestedReviewModeAccess ?? undefined,
            });
        };
        const comment = () =>
            mockCodeManagementService.createSingleIssueComment.mock
                .calls[0]?.[0]?.body as string | undefined;

        it.each([
            ['heavy', { heavyBlocked: true }, 'Heavy review by command'],
            ['ultra', { ultraBlocked: true }, 'Ultra review by command'],
        ] as const)(
            '--%s turned off runs no review and tells the PR who can turn it on',
            async (mode, config, text) => {
                byKey(config);

                const result = await run(mode);

                expect(result.statusInfo?.status).toBe('skipped');
                expect(result.heavy).toBeFalsy();
                expect(result.ultra).toBeUndefined();
                expect(comment()).toContain(text);
                expect(comment()).toContain('organization owner');
                expect(result.statusInfo?.message).toBe(comment());
                expect(result.pipelineMetadata?.notificationHandled).toBe(true);
            },
        );

        it.each([
            ['heavy', 'none', 'Someone with write access can ask for it.'],
            ['ultra', 'none', 'Someone with write access can ask for it.'],
            ['ultra', 'unknown', 'Kody could not check yours'],
            ['heavy', null, 'Kody could not check yours'],
            ['ultra', null, 'Kody could not check yours'],
        ] as const)(
            '--%s from someone whose write access is %s runs no review and says why',
            async (mode, access, text) => {
                byKey(undefined);

                const result = await run(mode, undefined, access);

                expect(result.statusInfo?.status).toBe('skipped');
                expect(result.heavy).toBeFalsy();
                expect(result.ultra).toBeUndefined();
                expect(comment()).toContain('needs write access');
                expect(comment()).toContain(text);
                expect(result.statusInfo?.message).toBe(comment());
            },
        );

        it.each([
            ['with write access', 'heavy', 'write'],
            ['--balanced, which needs none', 'balanced', 'none'],
        ] as const)('a command %s runs the review', async (_, mode, access) => {
            byKey(undefined);

            const result = await run(mode, undefined, access);

            expect(result.statusInfo?.status).not.toBe('skipped');
            expect(comment()).toBeUndefined();
        });

        it('a reply the platform refused leaves the usual skip notification', async () => {
            byKey({ heavyBlocked: true });
            mockCodeManagementService.createSingleIssueComment.mockResolvedValue(
                null,
            );

            const result = await run('heavy');

            expect(result.statusInfo?.status).toBe('skipped');
            expect(result.pipelineMetadata?.notificationHandled).toBe(false);
        });

        it.each([
            ['--heavy with only Ultra off', 'heavy', { ultraBlocked: true }],
            ['--ultra with only Heavy off', 'ultra', { heavyBlocked: true }],
            ['--heavy with nothing stored', 'heavy', undefined],
            [
                '--balanced with both off',
                'balanced',
                { heavyBlocked: true, ultraBlocked: true },
            ],
        ] as const)('%s runs the review', async (_, mode, config) => {
            byKey(config);

            const result = await run(mode);

            expect(result.statusInfo?.status).not.toBe('skipped');
            expect(comment()).toBeUndefined();
        });

        it.each([
            ['heavy', { heavyBlocked: true }],
            ['ultra', { ultraBlocked: true }],
        ] as const)(
            'settings routing to %s still run it with the command off',
            async (mode, config) => {
                byKey(config);

                const result = await run(undefined, mode);

                expect(result.statusInfo?.status).not.toBe('skipped');
                expect(
                    mode === 'heavy' ? result.heavy : result.ultra,
                ).toBeTruthy();
            },
        );
    });
});

describe('ValidateConfigStage — base branch scope', () => {
    let stage: ValidateConfigStage;

    const orgAndTeam = { organizationId: 'org-1', teamId: 'team-1' } as any;

    const validate = (
        configBaseBranches: string[] | undefined,
        apiBaseBranch: string | undefined,
        targetBranch: string,
        sourceBranch = 'feature/x',
    ) =>
        stage['_isBranchLogicValid'](
            sourceBranch,
            targetBranch,
            configBaseBranches,
            apiBaseBranch,
            'github' as any,
            orgAndTeam,
        );

    beforeEach(async () => {
        const module: TestingModule = await Test.createTestingModule({
            providers: [
                ValidateConfigStage,
                {
                    provide: AUTOMATION_EXECUTION_SERVICE_TOKEN,
                    useValue: { findLatestExecutionByFilters: jest.fn() },
                },
                {
                    provide: ORGANIZATION_PARAMETERS_SERVICE_TOKEN,
                    useValue: { findByKey: jest.fn() },
                },
                {
                    provide: PermissionValidationService,
                    useValue: {
                        gateKodusCreditsForSlot: jest
                            .fn()
                            .mockResolvedValue(null),
                    },
                },
                {
                    provide: CodeManagementService,
                    useValue: { createSingleIssueComment: jest.fn() },
                },
            ],
        }).compile();

        stage = module.get<ValidateConfigStage>(ValidateConfigStage);
    });

    describe('missing config (undefined / not an array)', () => {
        it('does not block when baseBranches is undefined', () => {
            expect(validate(undefined, 'main', 'develop').canProceed).toBe(
                true,
            );
        });

        it('does not block when baseBranches is corrupt', () => {
            expect(validate('main' as any, 'main', 'develop').canProceed).toBe(
                true,
            );
        });
    });

    describe('empty list — scope is the repository default branch', () => {
        it('reviews a PR targeting the default branch', () => {
            expect(validate([], 'main', 'main').canProceed).toBe(true);
        });

        it('skips a PR targeting a non-default branch', () => {
            const result = validate([], 'main', 'develop');

            expect(result.canProceed).toBe(false);
            expect(result.details?.message).toContain('develop');
        });

        it('falls back to reviewing when the default branch is unknown', () => {
            expect(validate([], undefined, 'develop').canProceed).toBe(true);
        });
    });

    describe('non-empty list — scope is the configured patterns', () => {
        it('reviews a PR targeting a configured branch', () => {
            expect(validate(['develop'], 'main', 'develop').canProceed).toBe(
                true,
            );
        });

        it('still reviews a PR targeting the default branch', () => {
            expect(validate(['develop'], 'main', 'main').canProceed).toBe(true);
        });

        it('skips a PR targeting a branch outside the patterns', () => {
            expect(validate(['develop'], 'main', 'staging').canProceed).toBe(
                false,
            );
        });

        it('lets an explicit exclusion opt the default branch out', () => {
            expect(
                validate(['develop', '!main'], 'main', 'main').canProceed,
            ).toBe(false);
        });

        it('matches wildcard patterns', () => {
            expect(
                validate(['release/*'], 'main', 'release/2.0').canProceed,
            ).toBe(true);
        });
    });
});

describe('ValidateConfigStage — the skip reason a notice explains', () => {
    let stage: ValidateConfigStage;
    let findLatestExecutionByFilters: jest.Mock;

    const automaticRun = (
        overrides: {
            pullRequest?: Record<string, unknown>;
            config?: Record<string, unknown>;
        } = {},
    ): CodeReviewPipelineContext =>
        ({
            origin: 'automation',
            platformType: 'github',
            teamAutomationId: 'team-automation-id',
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            repository: { id: 'repo-1', name: 'repo' },
            pullRequest: {
                number: 1,
                title: 'feat: something',
                isDraft: false,
                base: { ref: 'main' },
                head: { ref: 'feature' },
                ...overrides.pullRequest,
            },
            codeReviewConfig: {
                automatedReviewActive: true,
                ignoredTitleKeywords: [],
                baseBranches: [],
                baseBranchDefault: 'main',
                runOnDraft: true,
                ...overrides.config,
            },
        }) as unknown as CodeReviewPipelineContext;

    beforeEach(async () => {
        findLatestExecutionByFilters = jest.fn().mockResolvedValue(null);
        const module: TestingModule = await Test.createTestingModule({
            providers: [
                ValidateConfigStage,
                {
                    provide: AUTOMATION_EXECUTION_SERVICE_TOKEN,
                    useValue: { findLatestExecutionByFilters },
                },
                {
                    provide: ORGANIZATION_PARAMETERS_SERVICE_TOKEN,
                    useValue: { findByKey: jest.fn().mockResolvedValue(null) },
                },
                {
                    provide: PermissionValidationService,
                    useValue: {
                        gateKodusCreditsForSlot: jest
                            .fn()
                            .mockResolvedValue(null),
                    },
                },
                {
                    provide: CodeManagementService,
                    useValue: { createSingleIssueComment: jest.fn() },
                },
            ],
        }).compile();

        stage = module.get<ValidateConfigStage>(ValidateConfigStage);
    });

    it('a draft carries the draft reason', async () => {
        const result = await stage.execute(
            automaticRun({
                pullRequest: { isDraft: true },
                config: { runOnDraft: false },
            }),
        );

        expect(result.statusInfo?.status).toBe(AutomationStatus.SKIPPED);
        expect(result.statusInfo?.reasonKey).toBe(SkipReason.DRAFT);
    });

    it('a title with an ignored keyword carries the title reason', async () => {
        const result = await stage.execute(
            automaticRun({
                pullRequest: { title: 'WIP: something' },
                config: { ignoredTitleKeywords: ['wip'] },
            }),
        );

        expect(result.statusInfo?.status).toBe(AutomationStatus.SKIPPED);
        expect(result.statusInfo?.reasonKey).toBe(SkipReason.TITLE_IGNORED);
    });

    it('a base branch outside the scope carries the branch reason', async () => {
        const result = await stage.execute(
            automaticRun({ pullRequest: { base: { ref: 'develop' } } }),
        );

        expect(result.statusInfo?.status).toBe(AutomationStatus.SKIPPED);
        expect(result.statusInfo?.reasonKey).toBe(SkipReason.BRANCH_MISMATCH);
    });

    it('manual mode after the first review carries the manual reason', async () => {
        findLatestExecutionByFilters.mockResolvedValue({ uuid: 'exec-1' });

        const result = await stage.execute(
            automaticRun({ config: { reviewCadence: { type: 'manual' } } }),
        );

        expect(result.statusInfo?.status).toBe(AutomationStatus.SKIPPED);
        expect(result.statusInfo?.reasonKey).toBe(SkipReason.MANUAL_CADENCE);
    });

    it('automated review turned off carries no reason: it is silenced, not explained', async () => {
        const result = await stage.execute(
            automaticRun({ config: { automatedReviewActive: false } }),
        );

        expect(result.statusInfo?.status).toBe(AutomationStatus.SKIPPED);
        expect(result.statusInfo?.reasonKey).toBeUndefined();
    });
});

describe('ValidateConfigStage — @kody -v naming no agent', () => {
    let stage: ValidateConfigStage;
    let createSingleIssueComment: jest.Mock;

    const agent = (id: string, name: string, enabled = true) => ({
        id,
        name,
        enabled,
        instructions: '',
        scope: {},
        tools: {},
        presentation: {
            tag: { color: 'blue' },
            format: 'inline',
            suggestedFix: 'when-confident',
        },
    });

    const buildContext = (
        onlyCustomAgent: string | undefined,
        customAgents: unknown[],
    ): CodeReviewPipelineContext =>
        ({
            origin: 'command',
            platformType: 'github',
            teamAutomationId: 'team-automation-id',
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            repository: { id: 'repo-1', name: 'repo' },
            pullRequest: {
                number: 7,
                title: 'feat: ledger',
                isDraft: false,
                base: { ref: 'main' },
                head: { ref: 'feature' },
            },
            onlyCustomAgent,
            codeReviewConfig: {
                automatedReviewActive: true,
                ignoredTitleKeywords: [],
                baseBranches: [],
                runOnDraft: true,
                customAgents,
            },
        }) as unknown as CodeReviewPipelineContext;

    beforeEach(async () => {
        createSingleIssueComment = jest.fn().mockResolvedValue({ id: 'c1' });
        const module: TestingModule = await Test.createTestingModule({
            providers: [
                ValidateConfigStage,
                {
                    provide: AUTOMATION_EXECUTION_SERVICE_TOKEN,
                    useValue: {
                        findLatestExecutionByFilters: jest
                            .fn()
                            .mockResolvedValue(null),
                    },
                },
                {
                    provide: ORGANIZATION_PARAMETERS_SERVICE_TOKEN,
                    useValue: { findByKey: jest.fn().mockResolvedValue(null) },
                },
                {
                    provide: PermissionValidationService,
                    useValue: {
                        gateKodusCreditsForSlot: jest
                            .fn()
                            .mockResolvedValue(null),
                    },
                },
                {
                    provide: CodeManagementService,
                    useValue: { createSingleIssueComment },
                },
                {
                    provide: LICENSE_SERVICE_TOKEN,
                    useValue: {
                        validateOrganizationLicense: jest
                            .fn()
                            .mockResolvedValue({
                                valid: true,
                                subscriptionStatus: 'active',
                                planType: 'teams_byok',
                            }),
                    },
                },
            ],
        }).compile();
        stage = module.get<ValidateConfigStage>(ValidateConfigStage);
    });

    it('answers on the PR with the agents it has, and skips the review', async () => {
        const result = await stage.execute(
            buildContext('ledgr', [
                agent('1', 'Ledger Rules'),
                agent('2', 'Data Contracts', false),
            ]),
        );

        expect(createSingleIssueComment).toHaveBeenCalledWith(
            expect.objectContaining({
                prNumber: 7,
                body: 'No custom agent named `ledgr` on this repository. Agents: `ledger-rules`, `data-contracts`.',
            }),
        );
        expect(result.statusInfo).toEqual({
            status: 'skipped',
            message: 'No custom agent matches the @kody -v command.',
        });
    });

    it('says so when the repository has no custom agents', async () => {
        await stage.execute(buildContext('ledger', []));

        expect(createSingleIssueComment).toHaveBeenCalledWith(
            expect.objectContaining({
                body: 'No custom agent named `ledger` on this repository. It has no custom agents.',
            }),
        );
    });

    it('runs the review when the slug names an agent, enabled or not', async () => {
        const result = await stage.execute(
            buildContext('data-contracts', [
                agent('2', 'Data Contracts', false),
            ]),
        );

        expect(createSingleIssueComment).not.toHaveBeenCalled();
        expect(result.statusInfo?.status).not.toBe('skipped');
    });
});

describe('ValidateConfigStage — custom agents plan gate', () => {
    let getPullRequest: jest.Mock;
    let stage: ValidateConfigStage;
    let createSingleIssueComment: jest.Mock;
    let validateOrganizationLicense: jest.Mock;

    const agent = {
        id: 'a1',
        name: 'Ledger Rules',
        enabled: true,
        instructions: '',
        scope: { include: ['package.json'] },
        tools: {},
        presentation: {
            tag: { color: 'blue' },
            format: 'inline',
            suggestedFix: 'when-confident',
        },
    };
    const knowledge = [
        { id: 'k1', kind: 'doc', path: 'docs/ledger.md', linkedTo: ['main'] },
    ];

    const FREE = {
        valid: true,
        subscriptionStatus: 'active',
        planType: 'free_byok',
    };
    const TEAMS = {
        valid: true,
        subscriptionStatus: 'active',
        planType: 'teams_byok',
    };
    const TRIAL = {
        valid: true,
        subscriptionStatus: 'trial',
        planType: 'teams_managed',
    };

    const buildContext = (
        onlyCustomAgent?: string,
        customAgents: unknown[] = [agent],
    ): CodeReviewPipelineContext =>
        ({
            origin: 'command',
            platformType: 'github',
            teamAutomationId: 'team-automation-id',
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            repository: { id: 'repo-1', name: 'repo' },
            pullRequest: {
                number: 7,
                title: 'feat: ledger',
                isDraft: false,
                base: { ref: 'main' },
                head: { ref: 'feature' },
            },
            onlyCustomAgent,
            codeReviewConfig: {
                automatedReviewActive: true,
                ignoredTitleKeywords: [],
                baseBranches: [],
                runOnDraft: true,
                customAgents,
                knowledge,
            },
        }) as unknown as CodeReviewPipelineContext;

    beforeEach(async () => {
        getPullRequest = jest.fn();
        createSingleIssueComment = jest.fn().mockResolvedValue({ id: 'c1' });
        validateOrganizationLicense = jest.fn();
        const module: TestingModule = await Test.createTestingModule({
            providers: [
                ValidateConfigStage,
                {
                    provide: AUTOMATION_EXECUTION_SERVICE_TOKEN,
                    useValue: {
                        findLatestExecutionByFilters: jest
                            .fn()
                            .mockResolvedValue(null),
                    },
                },
                {
                    provide: ORGANIZATION_PARAMETERS_SERVICE_TOKEN,
                    useValue: { findByKey: jest.fn().mockResolvedValue(null) },
                },
                {
                    provide: PermissionValidationService,
                    useValue: {
                        gateKodusCreditsForSlot: jest
                            .fn()
                            .mockResolvedValue(null),
                    },
                },
                {
                    provide: CodeManagementService,
                    useValue: { createSingleIssueComment, getPullRequest },
                },
                {
                    provide: LICENSE_SERVICE_TOKEN,
                    useValue: { validateOrganizationLicense },
                },
            ],
        }).compile();
        stage = module.get<ValidateConfigStage>(ValidateConfigStage);
    });

    it('on free, reviews without the custom agents and their skills and docs, keeping nothing to rescue', async () => {
        validateOrganizationLicense.mockResolvedValue(FREE);

        const result = await stage.execute(buildContext());

        expect(result.codeReviewConfig.customAgents).toEqual([]);
        expect(result.codeReviewConfig.knowledge).toEqual([]);
        expect(
            ignoredFilesForCustomAgents(result, [
                { filename: 'package.json' } as any,
            ]),
        ).toEqual([]);
        expect(result.statusInfo?.status).not.toBe('skipped');
        expect(createSingleIssueComment).not.toHaveBeenCalled();
    });

    it('on free, answers @kody -v with the plan and skips the review', async () => {
        validateOrganizationLicense.mockResolvedValue(FREE);

        const result = await stage.execute(buildContext('ledger-rules'));

        expect(createSingleIssueComment).toHaveBeenCalledWith(
            expect.objectContaining({
                prNumber: 7,
                body: `\`@kody -v ledger-rules\` did not run. ${CUSTOM_AGENTS_PLAN_REQUIRED}`,
            }),
        );
        expect(result.statusInfo).toEqual({
            status: 'skipped',
            message: "Custom agents are not on this organization's plan.",
        });
    });

    it.each([
        [null, { labels: ['bug'] }, ['bug'], undefined, 2],
        [{ labels: [] }, null, [], 'condition 1: label is-one-of', 1],
        [{}, null, undefined, 'condition 1: label lookup unavailable', 2],
    ] as const)(
        'distinguishes Azure response %j and retry %j',
        async (first, second, tags, reason, calls) => {
            validateOrganizationLicense.mockResolvedValue(TEAMS);
            getPullRequest
                .mockResolvedValueOnce(first)
                .mockResolvedValueOnce(second);
            const context = buildContext(undefined, [
                {
                    ...agent,
                    prConditions: [
                        {
                            field: 'label',
                            operator: 'is-one-of',
                            values: ['bug'],
                        },
                    ],
                },
            ]);
            const result = await stage.execute({
                ...context,
                platformType: PlatformType.AZURE_REPOS,
                pullRequest: {
                    ...context.pullRequest,
                    tags: ['bug'],
                    labels: ['bug'],
                } as any,
            });
            expect(getPullRequest).toHaveBeenCalledTimes(calls);
            expect(result.pullRequest.tags).toEqual(tags);
            expect(
                customAgentPrConditionSkipReason(
                    result.codeReviewConfig.customAgents[0],
                    result.pullRequest,
                ),
            ).toBe(reason);
        },
    );

    it.each([
        ['label', TEAMS, true],
        ['title', TEAMS, false],
        ['label', FREE, false],
    ] as const)(
        'Azure %s condition on %j requests labels only when needed',
        async (field, license, needed) => {
            validateOrganizationLicense.mockResolvedValue(license);
            getPullRequest.mockResolvedValue({ labels: ['bug'] });
            const context = buildContext(undefined, [
                {
                    ...agent,
                    prConditions: [
                        {
                            field,
                            operator:
                                field === 'label' ? 'is-one-of' : 'contains',
                            values: ['bug'],
                        },
                    ],
                },
            ]);
            const lookup = jest.spyOn(stage as any, 'readAzureLabels');
            const result = await stage.execute({
                ...context,
                pullRequest: {
                    ...context.pullRequest,
                    body: 'canary-private-body',
                },
                platformType: PlatformType.AZURE_REPOS,
            });
            if (needed) {
                const identity = {
                    organizationAndTeamData: {
                        organizationId: 'org-1',
                        teamId: 'team-1',
                        integrationId: undefined,
                    },
                    repository: {
                        id: 'repo-1',
                        name: 'repo',
                        fullName: undefined,
                    },
                    prNumber: 7,
                };
                expect(lookup.mock.calls).toStrictEqual([[identity]]);
                expect(getPullRequest.mock.calls).toStrictEqual([
                    [{ ...identity, includeAgentLabels: true }],
                ]);
                expect(result.pullRequest.tags).toEqual(['bug']);
                expect(
                    selectCustomAgents(
                        result.codeReviewConfig.customAgents,
                        undefined,
                        undefined,
                        result.pullRequest,
                    ),
                ).toHaveLength(1);
            } else {
                expect(getPullRequest).not.toHaveBeenCalled();
            }
        },
    );

    it.each([
        ['Teams', TEAMS],
        ['trial', TRIAL],
    ])(
        'on %s, keeps the custom agents and runs @kody -v',
        async (_, license) => {
            validateOrganizationLicense.mockResolvedValue(license);

            const result = await stage.execute(buildContext('ledger-rules'));

            expect(result.codeReviewConfig.customAgents).toEqual([agent]);
            expect(result.codeReviewConfig.knowledge).toEqual(knowledge);
            expect(createSingleIssueComment).not.toHaveBeenCalled();
            expect(result.statusInfo?.status).not.toBe('skipped');
        },
    );

    it('fails closed when the license cannot be read', async () => {
        validateOrganizationLicense.mockRejectedValue(
            new Error('billing down'),
        );

        const result = await stage.execute(buildContext());

        expect(result.codeReviewConfig.customAgents).toEqual([]);
        expect(result.codeReviewConfig.knowledge).toEqual([]);
    });

    it('does not read the license for a review with no custom agents', async () => {
        const context = buildContext(undefined, []);
        (context.codeReviewConfig as any).knowledge = [];

        await stage.execute(context);

        expect(validateOrganizationLicense).not.toHaveBeenCalled();
        expect(createSingleIssueComment).not.toHaveBeenCalled();
    });

    // Custom agents are a beta feature: a self-hosted install runs them only
    // with BETA_FEATURES=true, whatever its plan (#2425).
    describe('on a self-hosted install', () => {
        const betaFeatures = process.env.BETA_FEATURES;
        const alphaFeatures = process.env.ALPHA_FEATURES;

        beforeEach(() => {
            environment.API_CLOUD_MODE = false;
            delete process.env.BETA_FEATURES;
            // ALPHA_FEATURES also opens betas: one from the shell must not leak in.
            delete process.env.ALPHA_FEATURES;
            validateOrganizationLicense.mockResolvedValue(TEAMS);
        });

        afterEach(() => {
            environment.API_CLOUD_MODE = true;
            if (betaFeatures === undefined) {
                delete process.env.BETA_FEATURES;
            } else {
                process.env.BETA_FEATURES = betaFeatures;
            }
            if (alphaFeatures === undefined) {
                delete process.env.ALPHA_FEATURES;
            } else {
                process.env.ALPHA_FEATURES = alphaFeatures;
            }
        });

        it.each([
            ['unset', undefined],
            ['false', 'false'],
        ])(
            'with BETA_FEATURES %s, reviews without the custom agents and their skills and docs',
            async (_name, value) => {
                if (value !== undefined) process.env.BETA_FEATURES = value;

                const result = await stage.execute(buildContext());

                expect(result.codeReviewConfig.customAgents).toEqual([]);
                expect(result.codeReviewConfig.knowledge).toEqual([]);
                expect(result.statusInfo?.status).not.toBe('skipped');
                expect(createSingleIssueComment).not.toHaveBeenCalled();
            },
        );

        it('with BETA_FEATURES off, answers @kody -v with the reason and skips the review', async () => {
            const result = await stage.execute(buildContext('ledger-rules'));

            expect(createSingleIssueComment).toHaveBeenCalledWith(
                expect.objectContaining({
                    prNumber: 7,
                    body: `\`@kody -v ledger-rules\` did not run. ${CUSTOM_AGENTS_BETA_REQUIRED}`,
                }),
            );
            expect(result.statusInfo).toEqual({
                status: 'skipped',
                message:
                    'Custom agents are in beta and neither BETA_FEATURES nor ALPHA_FEATURES is on for this install.',
            });
        });
    });
});

describe('ValidateConfigStage — Kodus credits on the routed model', () => {
    let stage: ValidateConfigStage;
    let createIssueComment: jest.Mock;
    let gateKodusCreditsForSlot: jest.Mock;

    const kodusModel =
        'fireworks/accounts/fireworks/models/deepseek-v4-flash-0731';
    // m-A, m-B: the org's own OpenAI key; m-K: routed by Kodus.
    const config = (routing: any) => ({
        version: 2,
        credentials: [
            { id: 'c-oa', provider: 'openai', apiKey: 'enc-oa' },
            { id: 'c-kd', provider: 'kodus' },
        ],
        models: [
            { id: 'm-A', credentialId: 'c-oa', model: 'gpt-4o' },
            { id: 'm-B', credentialId: 'c-oa', model: 'gpt-5-mini' },
            { id: 'm-K', credentialId: 'c-kd', model: kodusModel },
        ],
        routing,
    });

    const buildContext = (
        reviewMode: 'balanced' | 'heavy',
        showStatusFeedback = true,
        platformType: PlatformType | string = 'github',
    ): CodeReviewPipelineContext =>
        ({
            origin: 'command',
            platformType,
            teamAutomationId: 'team-automation-id',
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            repository: { id: 'repo-1', name: 'repo' },
            pullRequest: {
                number: 3,
                title: 'feat: something',
                isDraft: false,
                base: { ref: 'main' },
                head: { ref: 'feature' },
            },
            pipelineMetadata: { showStatusFeedback },
            codeReviewConfig: {
                automatedReviewActive: true,
                ignoredTitleKeywords: [],
                baseBranches: [],
                runOnDraft: true,
                reviewMode,
            },
        }) as unknown as CodeReviewPipelineContext;

    const setup = async (routing: any) => {
        createIssueComment = jest.fn().mockResolvedValue({});
        gateKodusCreditsForSlot = jest.fn().mockResolvedValue({
            allowed: false,
            errorType: 'CREDITS_EXHAUSTED',
        });
        const module: TestingModule = await Test.createTestingModule({
            providers: [
                ValidateConfigStage,
                {
                    provide: AUTOMATION_EXECUTION_SERVICE_TOKEN,
                    useValue: {
                        findLatestExecutionByFilters: jest
                            .fn()
                            .mockResolvedValue(null),
                    },
                },
                {
                    provide: ORGANIZATION_PARAMETERS_SERVICE_TOKEN,
                    useValue: {
                        findByKey: jest.fn().mockResolvedValue({
                            configValue: config(routing),
                        }),
                    },
                },
                {
                    provide: CodeManagementService,
                    useValue: { createIssueComment },
                },
                {
                    provide: PermissionValidationService,
                    useValue: { gateKodusCreditsForSlot },
                },
                {
                    provide: LICENSE_SERVICE_TOKEN,
                    useValue: {
                        validateOrganizationLicense: jest
                            .fn()
                            .mockResolvedValue({
                                valid: true,
                                subscriptionStatus: 'active',
                                planType: 'teams_byok_monthly',
                            }),
                    },
                },
            ],
        }).compile();
        stage = module.get<ValidateConfigStage>(ValidateConfigStage);
    };

    it('skips a heavy review on a Kodus model the Balanced model did not gate, with the credits comment', async () => {
        await setup({
            defaultModelId: 'm-A',
            taskOverrides: { codeReviewHeavy: 'm-K' },
        });

        const result = await stage.execute(buildContext('heavy'));

        expect(gateKodusCreditsForSlot).toHaveBeenCalledWith(
            expect.objectContaining({ provider: 'kodus', model: kodusModel }),
            { organizationId: 'org-1', teamId: 'team-1' },
            'ValidateConfigStage',
        );
        expect(result.statusInfo?.status).toBe('skipped');
        expect(result.pipelineMetadata?.notificationHandled).toBe(true);
        expect(createIssueComment).toHaveBeenCalledWith(
            expect.objectContaining({
                prNumber: 3,
                body: `${KODUS_CREDITS_EXHAUSTED_COMMENT}\n\n<!-- kody-codereview -->`,
            }),
        );
    });

    it('on Bitbucket opens the credits comment with the chip and carries no HTML comment', async () => {
        await setup({
            defaultModelId: 'm-A',
            taskOverrides: { codeReviewHeavy: 'm-K' },
        });

        await stage.execute(
            buildContext('heavy', true, PlatformType.BITBUCKET),
        );

        const body = createIssueComment.mock.calls[0][0].body as string;
        expect(body.startsWith('`kody|code-review`\n\n## ')).toBe(true);
        expect(body).not.toContain('<!--');
    });

    it('posts no comment when status feedback is off', async () => {
        await setup({
            defaultModelId: 'm-A',
            taskOverrides: { codeReviewHeavy: 'm-K' },
        });

        const result = await stage.execute(buildContext('heavy', false));

        expect(result.statusInfo?.status).toBe('skipped');
        expect(createIssueComment).not.toHaveBeenCalled();
    });

    it('reviews when the Kodus credits cover the heavy review', async () => {
        await setup({
            defaultModelId: 'm-A',
            taskOverrides: { codeReviewHeavy: 'm-K' },
        });
        gateKodusCreditsForSlot.mockResolvedValue(null);

        const result = await stage.execute(buildContext('heavy'));

        expect(result.heavy).toBe(true);
        expect(result.statusInfo?.status).not.toBe('skipped');
        expect(result.codeReviewConfig.byokConfig?.provider).toBe('kodus');
    });

    it('checks the credits when a repository override routes a Balanced review to Kodus', async () => {
        await setup({ defaultModelId: 'm-A' });
        const context = buildContext('balanced');
        (context.codeReviewConfig as any).byokModelId = 'm-K';

        const result = await stage.execute(context);

        expect(gateKodusCreditsForSlot).toHaveBeenCalledWith(
            expect.objectContaining({ provider: 'kodus' }),
            { organizationId: 'org-1', teamId: 'team-1' },
            'ValidateConfigStage',
        );
        expect(result.statusInfo?.status).toBe('skipped');
    });

    it('does not read the credits when a repository override routes to the org key', async () => {
        await setup({ defaultModelId: 'm-A' });
        const context = buildContext('balanced');
        (context.codeReviewConfig as any).byokModelId = 'm-B';

        const result = await stage.execute(context);

        expect(gateKodusCreditsForSlot).not.toHaveBeenCalled();
        expect(result.statusInfo?.status).not.toBe('skipped');
        expect(result.codeReviewConfig.byokConfig?.model).toBe('gpt-5-mini');
    });

    it.each([
        [
            'a Balanced review',
            'balanced',
            {
                defaultModelId: 'm-A',
                taskOverrides: { codeReviewHeavy: 'm-K' },
            },
        ],
        [
            'a heavy review on the org key',
            'heavy',
            {
                defaultModelId: 'm-K',
                taskOverrides: { codeReviewHeavy: 'm-A' },
            },
        ],
        // The prerequisites already gated the Balanced model's Kodus credits.
        [
            'a heavy review when both models are Kodus',
            'heavy',
            { defaultModelId: 'm-K' },
        ],
    ])('does not read the credits again for %s', async (_, mode, routing) => {
        await setup(routing);

        const result = await stage.execute(buildContext(mode as any));

        expect(gateKodusCreditsForSlot).not.toHaveBeenCalled();
        expect(result.statusInfo?.status).not.toBe('skipped');
    });
});
