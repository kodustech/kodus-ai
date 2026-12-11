import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import { IAutomationExecutionService } from '@libs/automation/domain/automationExecution/contracts/automation-execution.service';
import { CodeReviewPipelineContext } from '@libs/code-review/pipeline/context/code-review-pipeline.context';
import { SUMMARY_GENERATION_FAILED_REASON } from '@libs/code-review/pipeline/constants/error-reasons';
import { StageVisibility } from '@libs/core/infrastructure/pipeline/enums/stage-visibility.enum';
import {
    CheckConclusion,
    CheckStatus,
} from '@libs/core/infrastructure/pipeline/interfaces/checks-adapter.interface';
import { IPipelineChecksService } from '@libs/core/infrastructure/pipeline/interfaces/pipeline-checks-service.interface';
import { PipelineObserverContext } from '@libs/core/infrastructure/pipeline/interfaces/pipeline-observer.interface';
import { CheckStageNames } from '@libs/core/infrastructure/pipeline/services/pipeline-checks.service';
import { DeliveryStatus } from '@libs/platformData/domain/pullRequests/enums/deliveryStatus.enum';
import {
    LlmErrorCategory,
    attachClassification,
} from '@libs/llm/error-classifier';
import { CodeReviewPipelineObserver } from './code-review-pipeline.observer';

describe('CodeReviewPipelineObserver', () => {
    let observer: CodeReviewPipelineObserver;
    let mockAutomationExecutionService: jest.Mocked<IAutomationExecutionService>;
    let mockPipelineCheckService: jest.Mocked<IPipelineChecksService>;
    let context: Partial<CodeReviewPipelineContext>;
    let observersContext: Partial<PipelineObserverContext>;

    beforeEach(() => {
        const stageLogs = new Map<string, any>();

        mockAutomationExecutionService = {
            updateCodeReview: jest
                .fn()
                .mockImplementation(
                    async (filter, data, message, stageName) => {
                        const result = {
                            execution: { uuid: 'exec-uuid' },
                            stageLog: { uuid: 'stage-log-uuid' },
                        };
                        if (stageName) {
                            stageLogs.set(stageName, result.stageLog);
                        }
                        return result;
                    },
                ),
            updateStageLog: jest.fn().mockResolvedValue(undefined),
            findLatestExecutionByFilters: jest.fn(),
            findLatestStageLog: jest
                .fn()
                .mockImplementation(async (uuid, stageName) => {
                    return stageLogs.get(stageName);
                }),
        } as any;

        mockPipelineCheckService = {
            startCheck: jest.fn().mockResolvedValue(undefined),
            updateCheck: jest.fn().mockResolvedValue(undefined),
            finalizeCheck: jest.fn().mockResolvedValue(undefined),
        };

        observer = new CodeReviewPipelineObserver(
            mockAutomationExecutionService,
            mockPipelineCheckService,
        );

        context = {
            pipelineMetadata: { lastExecution: { uuid: 'exec-1' } } as any,
            pullRequest: { number: 123 } as any,
            repository: { id: 'repo-1' } as any,
            organizationAndTeamData: { organizationId: 'org-1' } as any,
            correlationId: 'exec-1',
        };

        observersContext = {};
    });

    it('should start pipeline check on pipeline start', async () => {
        await observer.onPipelineStart(
            context as CodeReviewPipelineContext,
            observersContext,
        );

        expect(mockPipelineCheckService.startCheck).toHaveBeenCalledWith(
            observersContext,
            context,
            '_pipelineStart',
        );
    });

    it('should finalize pipeline check on pipeline finish (success)', async () => {
        context.statusInfo = { status: AutomationStatus.SUCCESS } as any;
        context.errors = [];

        await observer.onPipelineFinish(
            context as CodeReviewPipelineContext,
            observersContext,
        );

        expect(mockPipelineCheckService.finalizeCheck).toHaveBeenCalledWith(
            observersContext,
            context,
            CheckConclusion.SUCCESS,
            CheckStageNames._pipelineEndSuccess,
        );
    });

    it('should finalize pipeline check on pipeline finish (failure)', async () => {
        context.statusInfo = { status: AutomationStatus.ERROR } as any;
        context.errors = [
            {
                stage: 'FileAnalysisStage',
                substage: 'src/app.ts',
                error: new Error(
                    'MODEL_NOT_FOUND: hf:zai-org/GLM-4.6 is no longer supported',
                ),
            } as any,
        ];

        await observer.onPipelineFinish(
            context as CodeReviewPipelineContext,
            observersContext,
        );

        expect(mockPipelineCheckService.finalizeCheck).toHaveBeenCalledWith(
            observersContext,
            context,
            CheckConclusion.FAILURE,
            CheckStageNames._pipelineEndFailure,
            expect.stringContaining(
                'MODEL_NOT_FOUND: hf:zai-org/GLM-4.6 is no longer supported',
            ),
        );
    });

    // The stages that swallow their failures return normally, so statusInfo
    // never leaves SUCCESS — `errors[]` is the only evidence the run was
    // degraded. If the conclusion were driven by statusInfo alone, a dead LLM
    // provider would still publish a green check (#1568).
    it('finalizes as FAILURE on a critical error even when statusInfo says SUCCESS', async () => {
        context.statusInfo = { status: AutomationStatus.SUCCESS } as any;
        context.errors = [
            {
                stage: 'AgentReviewStage',
                error: new Error('Path not found: /chat/completions'),
                severity: 'critical',
            } as any,
        ];

        await observer.onPipelineFinish(
            context as CodeReviewPipelineContext,
            observersContext,
        );

        expect(mockPipelineCheckService.finalizeCheck).toHaveBeenCalledWith(
            observersContext,
            context,
            CheckConclusion.FAILURE,
            CheckStageNames._pipelineEndFailure,
            expect.stringContaining('Path not found: /chat/completions'),
        );
    });

    it('finalizes as NEUTRAL on a partial error even when statusInfo says SUCCESS', async () => {
        context.statusInfo = { status: AutomationStatus.SUCCESS } as any;
        context.errors = [
            {
                stage: 'UpdateCommentsAndGenerateSummaryStage',
                error: new Error('summary provider unreachable'),
                severity: 'partial',
            } as any,
        ];

        await observer.onPipelineFinish(
            context as CodeReviewPipelineContext,
            observersContext,
        );

        expect(mockPipelineCheckService.finalizeCheck).toHaveBeenCalledWith(
            observersContext,
            context,
            CheckConclusion.NEUTRAL,
            CheckStageNames._pipelineEndPartial,
            expect.stringContaining('summary provider unreachable'),
        );
    });

    it('finalizes as SUCCESS when the only error is a summary-generation failure (#1844)', async () => {
        context.statusInfo = { status: AutomationStatus.SUCCESS } as any;
        context.errors = [
            {
                stage: 'UpdateCommentsAndGenerateSummaryStage',
                error: new Error('summary provider unreachable'),
                severity: 'partial',
                metadata: {
                    message: 'Failed to generate summary',
                    reason: SUMMARY_GENERATION_FAILED_REASON,
                },
            } as any,
        ];

        await observer.onPipelineFinish(
            context as CodeReviewPipelineContext,
            observersContext,
        );

        expect(mockPipelineCheckService.finalizeCheck).toHaveBeenCalledWith(
            observersContext,
            context,
            CheckConclusion.SUCCESS,
            CheckStageNames._pipelineEndSuccess,
        );
    });

    it('still finalizes as NEUTRAL when a summary-generation failure co-occurs with a real partial error (#1844)', async () => {
        context.statusInfo = { status: AutomationStatus.SUCCESS } as any;
        context.errors = [
            {
                stage: 'UpdateCommentsAndGenerateSummaryStage',
                error: new Error('summary provider unreachable'),
                severity: 'partial',
                metadata: {
                    message: 'Failed to generate summary',
                    reason: SUMMARY_GENERATION_FAILED_REASON,
                },
            } as any,
            {
                stage: 'ValidateSuggestionsStage',
                error: new Error('validation timed out'),
                severity: 'partial',
            } as any,
        ];

        await observer.onPipelineFinish(
            context as CodeReviewPipelineContext,
            observersContext,
        );

        expect(mockPipelineCheckService.finalizeCheck).toHaveBeenCalledWith(
            observersContext,
            context,
            CheckConclusion.NEUTRAL,
            CheckStageNames._pipelineEndPartial,
            expect.stringContaining('validation timed out'),
        );
    });

    // A review that could not run because the org's own key has no credits is
    // not a failed review, same as one skipped for lack of a license (#2191):
    // a red check would block merges for something only the org can fix.
    it('finalizes as SKIPPED when every critical error is an exhausted API quota (#2191)', async () => {
        context.statusInfo = { status: AutomationStatus.ERROR } as any;
        context.errors = [
            {
                stage: 'AgentReviewStage',
                substage: 'agent:generalist',
                error: new Error(
                    'The configured API key (openai_compatible) is out of credits or has hit its billing limit.',
                ),
                severity: 'critical',
                metadata: {
                    category: 'generalist',
                    errorCategory: 'QUOTA_EXCEEDED',
                    orgOwnedKey: true,
                },
            } as any,
            {
                stage: 'AgentReviewStage',
                substage: 'agent:bug',
                error: new Error(
                    'The configured API key (openai_compatible) is out of credits or has hit its billing limit.',
                ),
                severity: 'critical',
                metadata: {
                    category: 'generalist',
                    errorCategory: 'QUOTA_EXCEEDED',
                    orgOwnedKey: true,
                },
            } as any,
        ];

        await observer.onPipelineFinish(
            context as CodeReviewPipelineContext,
            observersContext,
        );

        expect(mockPipelineCheckService.finalizeCheck).toHaveBeenCalledWith(
            observersContext,
            context,
            CheckConclusion.SKIPPED,
            CheckStageNames._pipelineEndSkipped,
            expect.stringContaining('out of credits'),
        );
    });

    it.each([
        [
            'lineComments',
            DeliveryStatus.SENT,
            CheckConclusion.NEUTRAL,
            CheckStageNames._pipelineEndPartial,
        ],
        [
            'prLevelCommentResults',
            DeliveryStatus.SENT,
            CheckConclusion.NEUTRAL,
            CheckStageNames._pipelineEndPartial,
        ],
        [
            'lineComments',
            DeliveryStatus.FAILED,
            CheckConclusion.SKIPPED,
            CheckStageNames._pipelineEndSkipped,
        ],
        [
            'prLevelCommentResults',
            DeliveryStatus.NOT_SENT,
            CheckConclusion.SKIPPED,
            CheckStageNames._pipelineEndSkipped,
        ],
    ] as const)(
        'concludes an exhausted primary review when %s records a %s finding',
        async (channel, deliveryStatus, conclusion, stage) => {
            context.statusInfo = { status: AutomationStatus.ERROR };
            context.errors = [
                {
                    stage: 'AgentReviewStage',
                    error: new Error('Org key has no credits'),
                    severity: 'critical',
                    metadata: {
                        errorCategory: LlmErrorCategory.QUOTA_EXCEEDED,
                        orgOwnedKey: true,
                    },
                },
            ];
            context[channel] = [
                {
                    comment: { path: 'src/user.ts', body: 'Missing check' },
                    deliveryStatus,
                },
            ];

            await observer.onPipelineFinish(
                context as CodeReviewPipelineContext,
                observersContext,
            );

            expect(mockPipelineCheckService.finalizeCheck).toHaveBeenCalledWith(
                observersContext,
                context,
                conclusion,
                stage,
                '- Org key has no credits',
            );
        },
    );

    it('keeps an explicit partial review status when its only error is exhausted org quota', async () => {
        context.statusInfo = { status: AutomationStatus.PARTIAL_ERROR };
        context.errors = [
            {
                stage: 'AgentReviewStage',
                error: new Error('Org key has no credits'),
                severity: 'critical',
                metadata: {
                    errorCategory: LlmErrorCategory.QUOTA_EXCEEDED,
                    orgOwnedKey: true,
                },
            },
        ];

        await observer.onPipelineFinish(
            context as CodeReviewPipelineContext,
            observersContext,
        );

        expect(mockPipelineCheckService.finalizeCheck).toHaveBeenCalledWith(
            observersContext,
            context,
            CheckConclusion.NEUTRAL,
            CheckStageNames._pipelineEndPartial,
            '- Org key has no credits',
        );
    });

    it('still finalizes as FAILURE when an exhausted quota co-occurs with another critical error (#2191)', async () => {
        context.statusInfo = { status: AutomationStatus.ERROR } as any;
        context.errors = [
            {
                stage: 'AgentReviewStage',
                substage: 'agent:generalist',
                error: new Error(
                    'The configured API key (openai_compatible) is out of credits or has hit its billing limit.',
                ),
                severity: 'critical',
                metadata: {
                    category: 'generalist',
                    errorCategory: 'QUOTA_EXCEEDED',
                },
            } as any,
            {
                stage: 'AgentReviewStage',
                substage: 'agent:bug',
                error: new Error('Path not found: /chat/completions'),
                severity: 'critical',
                metadata: { category: 'bug', errorCategory: 'UNKNOWN' },
            } as any,
        ];

        await observer.onPipelineFinish(
            context as CodeReviewPipelineContext,
            observersContext,
        );

        expect(mockPipelineCheckService.finalizeCheck).toHaveBeenCalledWith(
            observersContext,
            context,
            CheckConclusion.FAILURE,
            CheckStageNames._pipelineEndFailure,
            expect.any(String),
        );
    });

    // The managed key is Kodus's: the org cannot top it up, so the review
    // failed and the check must say so.
    it('finalizes as FAILURE when the exhausted quota is on the Kodus-managed key', async () => {
        context.statusInfo = { status: AutomationStatus.ERROR } as any;
        context.errors = [
            {
                stage: 'AgentReviewStage',
                substage: 'agent:generalist',
                error: new Error(
                    'The configured API key (openai_compatible) is out of credits or has hit its billing limit.',
                ),
                severity: 'critical',
                metadata: {
                    category: 'generalist',
                    errorCategory: 'QUOTA_EXCEEDED',
                    orgOwnedKey: false,
                },
            } as any,
        ];

        await observer.onPipelineFinish(
            context as CodeReviewPipelineContext,
            observersContext,
        );

        expect(mockPipelineCheckService.finalizeCheck).toHaveBeenCalledWith(
            observersContext,
            context,
            CheckConclusion.FAILURE,
            CheckStageNames._pipelineEndFailure,
            expect.any(String),
        );
    });

    // An auxiliary agent that dies on the same exhausted org key is the
    // outage. Only that shape changes (NEUTRAL → SKIPPED). The other six
    // are the cases that must stay put.
    // The conclusion has to survive a failed post (#1849): the stale-review
    // watchdog posts it again from what the run recorded on its row.
    describe('recording the check conclusion', () => {
        const NOW = new Date('2026-12-08T12:00:00.000Z');
        const reference = {
            id: 77,
            headSha: 'sha-1',
            repository: { owner: 'owner', name: 'repo' },
        };

        afterEach(() => {
            jest.useRealTimers();
        });

        beforeEach(() => {
            // Only the clock: the observer awaits real promises.
            jest.useFakeTimers({
                now: NOW,
                doNotFake: [
                    'hrtime',
                    'nextTick',
                    'performance',
                    'queueMicrotask',
                    'setImmediate',
                    'clearImmediate',
                    'setInterval',
                    'clearInterval',
                    'setTimeout',
                    'clearTimeout',
                ],
            });
            context.pullRequest = {
                number: 123,
                head: { sha: 'sha-1' },
            } as any;
            context.repository = {
                id: 'repo-1',
                fullName: 'owner/repo',
            } as any;
            context.statusInfo = { status: AutomationStatus.ERROR } as any;
            context.errors = [
                {
                    stage: 'AgentReviewStage',
                    error: new Error('provider unreachable'),
                    severity: 'critical',
                } as any,
            ];
            mockAutomationExecutionService.mergeCheckRun = jest
                .fn()
                .mockResolvedValue(true);
        });

        const finalized = (written: boolean) => ({
            checkRunId: 77,
            conclusion: CheckConclusion.FAILURE,
            output: { title: 'Code Review Failed', summary: 'unreachable' },
            written,
        });

        it('stores the check reference when the check starts', async () => {
            mockPipelineCheckService.startCheck.mockImplementation(
                async (observerContext) => {
                    observerContext.checkRunId = 77;
                },
            );

            await observer.onPipelineStart(
                context as CodeReviewPipelineContext,
                observersContext,
            );

            expect(
                mockAutomationExecutionService.mergeCheckRun,
            ).toHaveBeenCalledWith('exec-1', reference);
        });

        it('records the posted conclusion as concluded', async () => {
            mockPipelineCheckService.finalizeCheck.mockResolvedValue(
                finalized(true),
            );

            await observer.onPipelineFinish(
                context as CodeReviewPipelineContext,
                observersContext,
            );

            expect(
                mockAutomationExecutionService.mergeCheckRun,
            ).toHaveBeenCalledWith('exec-1', {
                ...reference,
                conclusion: CheckConclusion.FAILURE,
                output: { title: 'Code Review Failed', summary: 'unreachable' },
                concludedAt: NOW.toISOString(),
                concludedBy: 'pipeline',
            });
        });

        it('records a conclusion the platform refused, without marking it concluded', async () => {
            mockPipelineCheckService.finalizeCheck.mockResolvedValue(
                finalized(false),
            );

            await observer.onPipelineFinish(
                context as CodeReviewPipelineContext,
                observersContext,
            );

            expect(
                mockAutomationExecutionService.mergeCheckRun,
            ).toHaveBeenCalledWith('exec-1', {
                ...reference,
                conclusion: CheckConclusion.FAILURE,
                output: { title: 'Code Review Failed', summary: 'unreachable' },
            });
        });

        it.each([
            [
                'skipped',
                { status: AutomationStatus.SKIPPED, message: 'No changes' },
                [],
                CheckConclusion.SKIPPED,
                '_pipelineEndSkipped',
            ],
            [
                'partial',
                { status: AutomationStatus.SUCCESS },
                [
                    {
                        stage: 'PRLevelCommentsStage',
                        error: new Error('comment failed'),
                        severity: 'partial',
                    },
                ],
                CheckConclusion.NEUTRAL,
                '_pipelineEndPartial',
            ],
            [
                'successful',
                { status: AutomationStatus.SUCCESS },
                [],
                CheckConclusion.SUCCESS,
                '_pipelineEndSuccess',
            ],
        ])(
            'records the conclusion of a %s run',
            async (_case, statusInfo, errors, conclusion, stageName) => {
                context.statusInfo = statusInfo as any;
                context.errors = errors as any;
                mockPipelineCheckService.finalizeCheck.mockImplementation(
                    async (_observerContext, _context, posted, stageName) => ({
                        checkRunId: 77,
                        conclusion: posted,
                        output: { title: stageName, summary: 'summary' },
                        written: true,
                    }),
                );

                await observer.onPipelineFinish(
                    context as CodeReviewPipelineContext,
                    observersContext,
                );

                expect(
                    mockAutomationExecutionService.mergeCheckRun,
                ).toHaveBeenCalledWith('exec-1', {
                    ...reference,
                    conclusion,
                    output: { title: stageName, summary: 'summary' },
                    concludedAt: NOW.toISOString(),
                    concludedBy: 'pipeline',
                });
            },
        );

        it('records nothing when the run had no check to conclude', async () => {
            mockPipelineCheckService.finalizeCheck.mockResolvedValue(null);

            await observer.onPipelineFinish(
                context as CodeReviewPipelineContext,
                observersContext,
            );

            expect(
                mockAutomationExecutionService.mergeCheckRun,
            ).not.toHaveBeenCalled();
        });

        it('finishes the pipeline when the record cannot be written', async () => {
            mockPipelineCheckService.finalizeCheck.mockResolvedValue(
                finalized(true),
            );
            mockAutomationExecutionService.mergeCheckRun = jest
                .fn()
                .mockRejectedValue(new Error('connection reset'));

            await expect(
                observer.onPipelineFinish(
                    context as CodeReviewPipelineContext,
                    observersContext,
                ),
            ).resolves.toBeUndefined();
        });
    });

    describe('auxiliary exhausted-key failures', () => {
        const quotaError = (
            substage: string,
            severity: 'critical' | 'partial',
            metadata: Record<string, unknown> = {},
        ) =>
            ({
                stage: 'AgentReviewStage',
                substage,
                error: new Error(
                    'The configured API key (openai_compatible) is out of credits or has hit its billing limit.',
                ),
                severity,
                metadata: {
                    errorCategory: LlmErrorCategory.QUOTA_EXCEEDED,
                    orgOwnedKey: true,
                    ...metadata,
                },
            }) as any;

        const finish = async (
            conclusion: CheckConclusion,
            stage: (typeof CheckStageNames)[keyof typeof CheckStageNames],
        ) => {
            await observer.onPipelineFinish(
                context as CodeReviewPipelineContext,
                observersContext,
            );
            expect(mockPipelineCheckService.finalizeCheck).toHaveBeenCalledWith(
                observersContext,
                context,
                conclusion,
                stage,
                expect.any(String),
            );
        };

        it('skips a full outage when kody-rules also exhausts the org key', async () => {
            context.statusInfo = { status: AutomationStatus.ERROR } as any;
            context.errors = [
                quotaError('agent:generalist', 'critical'),
                quotaError('agent:kody-rules', 'partial'),
            ];

            await finish(
                CheckConclusion.SKIPPED,
                CheckStageNames._pipelineEndSkipped,
            );
        });

        it('stays NEUTRAL when bug finished and security exhausted the org key', async () => {
            context.statusInfo = {
                status: AutomationStatus.IN_PROGRESS,
            } as any;
            context.errors = [quotaError('agent:security', 'partial')];

            await finish(
                CheckConclusion.NEUTRAL,
                CheckStageNames._pipelineEndPartial,
            );
        });

        it('stays SKIPPED when only generalist exhausts the org key', async () => {
            context.statusInfo = { status: AutomationStatus.ERROR } as any;
            context.errors = [quotaError('agent:generalist', 'critical')];

            await finish(
                CheckConclusion.SKIPPED,
                CheckStageNames._pipelineEndSkipped,
            );
        });

        it('stays NEUTRAL when kody-rules fails with UNKNOWN beside the exhausted key', async () => {
            context.statusInfo = { status: AutomationStatus.ERROR } as any;
            context.errors = [
                quotaError('agent:generalist', 'critical'),
                {
                    stage: 'AgentReviewStage',
                    substage: 'agent:kody-rules',
                    error: new Error('rules judge failed'),
                    severity: 'partial',
                    metadata: {
                        errorCategory: LlmErrorCategory.UNKNOWN,
                        orgOwnedKey: true,
                    },
                } as any,
            ];

            await finish(
                CheckConclusion.NEUTRAL,
                CheckStageNames._pipelineEndPartial,
            );
        });

        it('stays NEUTRAL when a rules finding was sent', async () => {
            context.statusInfo = { status: AutomationStatus.ERROR } as any;
            context.errors = [quotaError('agent:generalist', 'critical')];
            context.lineComments = [
                { deliveryStatus: DeliveryStatus.SENT },
            ] as any;

            await finish(
                CheckConclusion.NEUTRAL,
                CheckStageNames._pipelineEndPartial,
            );
        });

        it('stays NEUTRAL when a custom agent was truncated', async () => {
            context.statusInfo = { status: AutomationStatus.ERROR } as any;
            context.errors = [
                quotaError('agent:generalist', 'critical'),
                {
                    stage: 'AgentReviewStage',
                    substage: 'agent:custom-agent:style',
                    error: new Error(
                        'Agent "custom-agent:style" ran out of steps',
                    ),
                    severity: 'partial',
                    metadata: { agentName: 'custom-agent:style' },
                } as any,
            ];

            await finish(
                CheckConclusion.NEUTRAL,
                CheckStageNames._pipelineEndPartial,
            );
        });

        it('stays FAILURE when the exhausted key is Kodus-managed', async () => {
            context.statusInfo = { status: AutomationStatus.ERROR } as any;
            context.errors = [
                quotaError('agent:generalist', 'critical', {
                    orgOwnedKey: false,
                }),
            ];

            await finish(
                CheckConclusion.FAILURE,
                CheckStageNames._pipelineEndFailure,
            );
        });
    });

    it('finalizes as NEUTRAL when an exhausted org quota comes with a partial error from another agent', async () => {
        context.statusInfo = { status: AutomationStatus.ERROR } as any;
        context.errors = [
            {
                stage: 'AgentReviewStage',
                substage: 'agent:generalist',
                error: new Error(
                    'The configured API key (openai_compatible) is out of credits or has hit its billing limit.',
                ),
                severity: 'critical',
                metadata: {
                    category: 'generalist',
                    errorCategory: 'QUOTA_EXCEEDED',
                    orgOwnedKey: true,
                },
            } as any,
            {
                stage: 'AgentReviewStage',
                substage: 'agent:security',
                error: new Error('Agent stopped at the step limit'),
                severity: 'partial',
                metadata: { category: 'security' },
            } as any,
        ];

        await observer.onPipelineFinish(
            context as CodeReviewPipelineContext,
            observersContext,
        );

        expect(mockPipelineCheckService.finalizeCheck).toHaveBeenCalledWith(
            observersContext,
            context,
            CheckConclusion.NEUTRAL,
            CheckStageNames._pipelineEndPartial,
            expect.any(String),
        );
    });

    it('should finalize pipeline check on pipeline finish (skipped)', async () => {
        context.statusInfo = {
            status: AutomationStatus.SKIPPED,
            message: 'Skipped reason',
        } as any;

        await observer.onPipelineFinish(
            context as CodeReviewPipelineContext,
            observersContext,
        );

        expect(mockPipelineCheckService.finalizeCheck).toHaveBeenCalledWith(
            observersContext,
            context,
            CheckConclusion.SKIPPED,
            CheckStageNames._pipelineEndSkipped,
            'Skipped reason',
        );
    });

    describe('business logic beside the review (#2747)', () => {
        const start = 'BusinessLogicValidationStage';
        const settle = 'AwaitBusinessLogicValidationStage';

        it('keeps the business logic row running while the review goes on, and ends it with the outcome', async () => {
            const ctx = context as CodeReviewPipelineContext;
            await observer.onStageStart(start, ctx, observersContext);
            await observer.onStageFinish(
                start,
                {
                    ...ctx,
                    businessLogicOutcome: {
                        kind: 'pending',
                        message: 'Checking the pull request against its task.',
                    },
                } as CodeReviewPipelineContext,
                observersContext,
            );

            expect(
                mockAutomationExecutionService.updateStageLog,
            ).not.toHaveBeenCalled();

            await observer.onStageStart(settle, ctx, observersContext);
            await observer.onStageFinish(
                settle,
                {
                    ...ctx,
                    businessLogicOutcome: {
                        kind: 'gap_found',
                        message: 'Business logic gap detected',
                    },
                } as CodeReviewPipelineContext,
                observersContext,
            );

            expect(
                mockAutomationExecutionService.updateCodeReview,
            ).toHaveBeenCalledTimes(1);
            expect(
                mockAutomationExecutionService.updateStageLog,
            ).toHaveBeenCalledWith(
                'stage-log-uuid',
                expect.objectContaining({
                    status: AutomationStatus.SUCCESS,
                    message: 'Business logic gap detected',
                }),
            );
        });
    });

    it('should log stage start and store log ID in map', async () => {
        await observer.onStageStart(
            'TestStage',
            context as CodeReviewPipelineContext,
            observersContext,
        );

        expect(mockPipelineCheckService.updateCheck).toHaveBeenCalledWith(
            observersContext,
            context,
            'TestStage',
            CheckStatus.IN_PROGRESS,
        );

        expect(
            mockAutomationExecutionService.updateCodeReview,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                uuid: 'exec-1',
            }),
            expect.objectContaining({ status: AutomationStatus.IN_PROGRESS }),
            'Starting...',
            'TestStage',
            undefined,
        );
    });

    it('should update stage log on finish using ID from map', async () => {
        // First, start the stage to populate the map
        await observer.onStageStart(
            'TestStage',
            context as CodeReviewPipelineContext,
            observersContext,
        );

        // Then finish the stage
        await observer.onStageFinish(
            'TestStage',
            context as CodeReviewPipelineContext,
            observersContext,
        );

        expect(mockPipelineCheckService.updateCheck).toHaveBeenCalledWith(
            observersContext,
            context,
            'TestStage',
            expect.anything(),
        );

        expect(
            mockAutomationExecutionService.updateStageLog,
        ).toHaveBeenCalledWith(
            'stage-log-uuid',
            expect.objectContaining({
                status: AutomationStatus.SUCCESS,
                message: '',
                finishedAt: expect.any(Date),
            }),
        );
    });

    // A Kody Rules retry reuses only an execution whose comment stages
    // stored their findings (#2412).
    it.each([
        ['CreatePrLevelCommentsStage', 'prLevelSuggestionsSaved', true, true],
        ['CreateFileCommentsStage', 'fileSuggestionsSaved', false, false],
        ['CreateFileCommentsStage', 'fileSuggestionsSaved', undefined, false],
    ])(
        'records on the %s log whether it stored the findings (%s: %s)',
        async (stageName, field, value, expected) => {
            const ctx = {
                ...context,
                [field]: value,
            } as CodeReviewPipelineContext;
            await observer.onStageStart(stageName, ctx, observersContext);
            await observer.onStageFinish(stageName, ctx, observersContext);

            expect(
                mockAutomationExecutionService.updateStageLog,
            ).toHaveBeenCalledWith(
                'stage-log-uuid',
                expect.objectContaining({
                    metadata: expect.objectContaining({
                        suggestionsSaved: expected,
                    }),
                }),
            );
        },
    );

    // With the pipeline end, it measures how long the checkout stays held
    // after its last read (#2628).
    it("records the sandbox's use on the AgentReviewStage log", async () => {
        const usage = {
            consumer: 'review',
            acquiredAt: new Date('2026-11-21T10:00:00Z'),
            firstUsedAt: new Date('2026-11-21T10:00:20Z'),
            lastUsedAt: new Date('2026-11-21T10:03:00Z'),
            releasedAt: new Date('2026-11-21T10:03:05Z'),
            stopAt: new Date('2026-11-21T10:03:35Z'),
        };
        context.sandboxHandle = { usage: () => usage } as any;

        await observer.onStageStart(
            'AgentReviewStage',
            context as CodeReviewPipelineContext,
            observersContext,
        );
        await observer.onStageFinish(
            'AgentReviewStage',
            context as CodeReviewPipelineContext,
            observersContext,
        );

        expect(
            mockAutomationExecutionService.updateStageLog,
        ).toHaveBeenCalledWith(
            'stage-log-uuid',
            expect.objectContaining({
                metadata: expect.objectContaining({ sandboxUsage: usage }),
            }),
        );
    });

    it('should fallback to creating new log on finish if log ID missing in map', async () => {
        // We do NOT call onStageStart, so the map is empty

        await observer.onStageFinish(
            'TestStage',
            context as CodeReviewPipelineContext,
            observersContext,
        );

        expect(
            mockAutomationExecutionService.updateCodeReview,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                uuid: 'exec-1',
            }),
            expect.objectContaining({ status: AutomationStatus.SUCCESS }),
            '',
            'TestStage',
            undefined,
        );
        expect(
            mockAutomationExecutionService.updateStageLog,
        ).not.toHaveBeenCalled();
    });

    it('should update stage log on error using ID from map', async () => {
        // Start to populate map
        await observer.onStageStart(
            'TestStage',
            context as CodeReviewPipelineContext,
            observersContext,
        );

        await observer.onStageError(
            'TestStage',
            new Error('Boom'),
            context as CodeReviewPipelineContext,
            observersContext,
        );

        expect(
            mockAutomationExecutionService.updateStageLog,
        ).toHaveBeenCalledWith(
            'stage-log-uuid',
            expect.objectContaining({
                status: AutomationStatus.ERROR,
                message: 'Boom',
                finishedAt: expect.any(Date),
            }),
        );
    });

    it('should update stage log on skipped using ID from map', async () => {
        // Start to populate map
        await observer.onStageStart(
            'TestStage',
            context as CodeReviewPipelineContext,
            observersContext,
        );

        await observer.onStageSkipped(
            'TestStage',
            'Some reason',
            context as CodeReviewPipelineContext,
            observersContext,
        );

        expect(
            mockAutomationExecutionService.updateStageLog,
        ).toHaveBeenCalledWith(
            'stage-log-uuid',
            expect.objectContaining({
                status: AutomationStatus.SKIPPED,
                message: 'Some reason',
                finishedAt: expect.any(Date),
            }),
        );
    });

    it('should handle multiple stages sequentially', async () => {
        const stage1Mock = {
            execution: { uuid: 'exec-uuid' },
            stageLog: { uuid: 'stage-log-1' },
        };
        const stage2Mock = {
            execution: { uuid: 'exec-uuid' },
            stageLog: { uuid: 'stage-log-2' },
        };

        mockAutomationExecutionService.updateCodeReview
            .mockResolvedValueOnce(stage1Mock as any)
            .mockResolvedValueOnce(stage2Mock as any);

        mockAutomationExecutionService.findLatestStageLog
            .mockResolvedValueOnce(stage1Mock.stageLog as any)
            .mockResolvedValueOnce(stage2Mock.stageLog as any);

        // Stage 1 Start
        await observer.onStageStart(
            'Stage1',
            context as CodeReviewPipelineContext,
            observersContext,
        );

        // Stage 1 Finish
        await observer.onStageFinish(
            'Stage1',
            context as CodeReviewPipelineContext,
            observersContext,
        );

        expect(
            mockAutomationExecutionService.updateStageLog,
        ).toHaveBeenLastCalledWith(
            'stage-log-1',
            expect.objectContaining({ message: '' }),
        );

        // Stage 2 Start
        await observer.onStageStart(
            'Stage2',
            context as CodeReviewPipelineContext,
            observersContext,
        );

        // Stage 2 Finish
        await observer.onStageFinish(
            'Stage2',
            context as CodeReviewPipelineContext,
            observersContext,
        );

        expect(
            mockAutomationExecutionService.updateStageLog,
        ).toHaveBeenLastCalledWith(
            'stage-log-2',
            expect.objectContaining({ message: '' }),
        );
    });

    it('should attempt to recover execution UUID if missing on stage finish', async () => {
        context.pipelineMetadata!.lastExecution = undefined;
        context.correlationId = undefined as any;
        // Mock recovery success
        mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
            {
                uuid: 'recovered-exec-uuid',
            } as any,
        );

        // Mock stage log found
        mockAutomationExecutionService.findLatestStageLog.mockResolvedValue({
            uuid: 'recovered-stage-log-uuid',
        } as any);

        await observer.onStageFinish(
            'TestStage',
            context as CodeReviewPipelineContext,
            observersContext,
        );

        // Verify recovery attempt
        expect(
            mockAutomationExecutionService.findLatestExecutionByFilters,
        ).toHaveBeenCalledWith({
            pullRequestNumber: 123,
            repositoryId: 'repo-1',
            status: AutomationStatus.IN_PROGRESS,
        });

        // Verify it used the recovered UUID to find the stage log
        expect(
            mockAutomationExecutionService.findLatestStageLog,
        ).toHaveBeenCalledWith('recovered-exec-uuid', 'TestStage');

        // Verify it updated the stage log
        expect(
            mockAutomationExecutionService.updateStageLog,
        ).toHaveBeenCalledWith(
            'recovered-stage-log-uuid',
            expect.objectContaining({
                status: AutomationStatus.SUCCESS,
                message: '',
            }),
        );
    });

    it('should fallback to default behavior if recovery fails', async () => {
        context.pipelineMetadata!.lastExecution = undefined;
        context.correlationId = undefined as any;
        // Mock recovery failure
        mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
            null,
        );

        await observer.onStageFinish(
            'TestStage',
            context as CodeReviewPipelineContext,
            observersContext,
        );

        // Verify recovery attempt
        expect(
            mockAutomationExecutionService.findLatestExecutionByFilters,
        ).toHaveBeenCalled();

        // Verify it did NOT try to find stage log (since no UUID recovered)
        expect(
            mockAutomationExecutionService.findLatestStageLog,
        ).not.toHaveBeenCalled();

        // Verify fallback to updateCodeReview
        expect(
            mockAutomationExecutionService.updateCodeReview,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                pullRequestNumber: 123,
                repositoryId: 'repo-1',
            }),
            expect.objectContaining({ status: AutomationStatus.SUCCESS }),
            '',
            'TestStage',
            undefined,
        );
    });

    it('should use correlationId as executionUuid when it is a valid UUID', async () => {
        // The observer only falls back to correlationId when it looks like
        // a real UUID — the CLI generates `corr_xxxx` strings that would
        // otherwise break uuid-typed DB queries.
        context.pipelineMetadata!.lastExecution = undefined;
        context.correlationId = 'a1b2c3d4-e5f6-7890-abcd-ef0123456789';

        await observer.onStageStart(
            'TestStage',
            context as CodeReviewPipelineContext,
            observersContext,
        );

        expect(
            mockAutomationExecutionService.updateCodeReview,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                uuid: 'a1b2c3d4-e5f6-7890-abcd-ef0123456789',
            }),
            expect.objectContaining({ status: AutomationStatus.IN_PROGRESS }),
            'Starting...',
            'TestStage',
            undefined,
        );
    });

    it('should fall back to pullRequestNumber/repositoryId when correlationId is not a UUID', async () => {
        // CLI-generated correlation ids like `corr_xxxx` must NOT be used as
        // executionUuid — they break uuid-typed DB queries. The observer
        // should fall back to the pr/repo composite filter instead.
        context.pipelineMetadata!.lastExecution = undefined;
        context.correlationId = 'corr_blrboR3jgLQ5_mnumj6d9';

        await observer.onStageStart(
            'TestStage',
            context as CodeReviewPipelineContext,
            observersContext,
        );

        expect(
            mockAutomationExecutionService.updateCodeReview,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                pullRequestNumber: 123,
                repositoryId: 'repo-1',
            }),
            expect.objectContaining({ status: AutomationStatus.IN_PROGRESS }),
            'Starting...',
            'TestStage',
            undefined,
        );
    });

    // A stage message the user can act on. The raw provider string for this
    // failure is "Not Found", which tells them nothing — the agent classifies
    // at the throw site and the UI shows that wording instead (#1568).
    it('shows the classified reason when the throw site attached one', async () => {
        const error = new Error('Not Found');
        attachClassification(error, {
            category: LlmErrorCategory.MODEL_NOT_FOUND,
            rawMessage: 'Not Found',
            friendlyMessage:
                'The configured model is not available on the provider. Verify the model name in your settings.',
        });
        context.errors = [
            { stage: 'AgentReviewStage', error, severity: 'critical' } as any,
        ];

        await observer.onStageStart(
            'AgentReviewStage',
            context as CodeReviewPipelineContext,
            observersContext,
        );
        await observer.onStageFinish(
            'AgentReviewStage',
            context as CodeReviewPipelineContext,
            observersContext,
        );

        expect(
            mockAutomationExecutionService.updateStageLog,
        ).toHaveBeenCalledWith(
            'stage-log-uuid',
            expect.objectContaining({
                message:
                    'The configured model is not available on the provider. Verify the model name in your settings.',
            }),
        );
    });

    // The screenshot in #1568: "Agent-Based Code Review — Success, 7s" for a
    // run whose LLM 404'd. The stage returns instead of throwing, so
    // onStageFinish (not onStageError) fires — the badge has to come from the
    // error the stage recorded, or a failed review renders green.
    it('logs a stage that RETURNED but recorded a critical error as ERROR', async () => {
        context.errors = [
            {
                stage: 'AgentReviewStage',
                error: new Error('Path not found: /chat/completions'),
                severity: 'critical',
            } as any,
        ];

        await observer.onStageStart(
            'AgentReviewStage',
            context as CodeReviewPipelineContext,
            observersContext,
        );
        await observer.onStageFinish(
            'AgentReviewStage',
            context as CodeReviewPipelineContext,
            observersContext,
        );

        expect(
            mockAutomationExecutionService.updateStageLog,
        ).toHaveBeenCalledWith(
            'stage-log-uuid',
            expect.objectContaining({
                status: AutomationStatus.ERROR,
                message: 'Path not found: /chat/completions',
            }),
        );
    });

    it('should log stage as PARTIAL_ERROR if context has errors with severity=partial for the stage', async () => {
        // severity is required to disambiguate partial-vs-critical at the
        // stage level — matches deriveFinalStatus in automationCodeReview.ts
        // so the per-stage badge and the automation rollup agree. Without
        // explicit severity, the default is 'critical' (per PipelineErrorSeverity)
        // and the stage maps to ERROR.
        context.errors = [
            {
                stage: 'TestStage',
                error: new Error('Partial error'),
                severity: 'partial',
            } as any,
        ];

        // Start stage to populate map
        await observer.onStageStart(
            'TestStage',
            context as CodeReviewPipelineContext,
            observersContext,
        );

        // Finish stage
        await observer.onStageFinish(
            'TestStage',
            context as CodeReviewPipelineContext,
            observersContext,
        );

        expect(
            mockAutomationExecutionService.updateStageLog,
        ).toHaveBeenCalledWith(
            'stage-log-uuid',
            expect.objectContaining({
                status: AutomationStatus.PARTIAL_ERROR,
                message: 'Partial error',
                finishedAt: expect.any(Date),
                metadata: expect.objectContaining({
                    partialErrors: expect.arrayContaining([
                        expect.objectContaining({
                            message: 'Partial error',
                        }),
                    ]),
                }),
            }),
        );
    });

    describe('error message propagation to code_review_execution', () => {
        it('should save actual error message for FileAnalysisStage (e.g. LLM rate limit)', async () => {
            const llmError =
                '429 Insufficient balance or no resource package. Please recharge.';
            context.errors = [
                {
                    stage: 'FileAnalysisStage',
                    substage: 'src/app.ts',
                    error: new Error(llmError),
                    metadata: { filename: 'src/app.ts' },
                },
            ];
            context.changedFiles = [{ filename: 'src/app.ts' }] as any;

            await observer.onStageStart(
                'FileAnalysisStage',
                context as CodeReviewPipelineContext,
                observersContext,
            );

            await observer.onStageFinish(
                'FileAnalysisStage',
                context as CodeReviewPipelineContext,
                observersContext,
            );

            expect(
                mockAutomationExecutionService.updateStageLog,
            ).toHaveBeenCalledWith(
                'stage-log-uuid',
                expect.objectContaining({
                    status: AutomationStatus.ERROR,
                    message: llmError,
                }),
            );
        });

        it('should save actual error message for ProcessFilesPrLevelReviewStage', async () => {
            context.errors = [
                {
                    stage: 'ProcessFilesPrLevelReviewStage',
                    substage: 'kody-rules',
                    error: new Error('Timeout waiting for LLM response'),
                    // kody-rules failure is auxiliary — the main review
                    // still has value, so the stage degrades partially.
                    severity: 'partial',
                },
            ];

            await observer.onStageStart(
                'ProcessFilesPrLevelReviewStage',
                context as CodeReviewPipelineContext,
                observersContext,
            );

            await observer.onStageFinish(
                'ProcessFilesPrLevelReviewStage',
                context as CodeReviewPipelineContext,
                observersContext,
            );

            expect(
                mockAutomationExecutionService.updateStageLog,
            ).toHaveBeenCalledWith(
                'stage-log-uuid',
                expect.objectContaining({
                    status: AutomationStatus.PARTIAL_ERROR,
                    message: 'Timeout waiting for LLM response',
                }),
            );
        });

        it('should deduplicate repeated errors and show unique messages only', async () => {
            const repeatedError =
                '429 Insufficient balance or no resource package. Please recharge.';
            context.errors = [
                {
                    stage: 'FileAnalysisStage',
                    substage: 'src/file1.ts',
                    error: new Error(repeatedError),
                    metadata: { filename: 'src/file1.ts' },
                },
                {
                    stage: 'FileAnalysisStage',
                    substage: 'src/file2.ts',
                    error: new Error(repeatedError),
                    metadata: { filename: 'src/file2.ts' },
                },
                {
                    stage: 'FileAnalysisStage',
                    substage: 'src/file3.ts',
                    error: new Error(repeatedError),
                    metadata: { filename: 'src/file3.ts' },
                },
            ];
            context.changedFiles = [
                { filename: 'src/file1.ts' },
                { filename: 'src/file2.ts' },
                { filename: 'src/file3.ts' },
            ] as any;

            await observer.onStageStart(
                'FileAnalysisStage',
                context as CodeReviewPipelineContext,
                observersContext,
            );

            await observer.onStageFinish(
                'FileAnalysisStage',
                context as CodeReviewPipelineContext,
                observersContext,
            );

            expect(
                mockAutomationExecutionService.updateStageLog,
            ).toHaveBeenCalledWith(
                'stage-log-uuid',
                expect.objectContaining({
                    message: `${repeatedError}`,
                }),
            );
        });

        it('should show one reason plus a count of the remaining issues', async () => {
            context.errors = [
                {
                    stage: 'FileAnalysisStage',
                    substage: 'src/a.ts',
                    error: new Error('Error type A'),
                    metadata: { filename: 'src/a.ts' },
                },
                {
                    stage: 'FileAnalysisStage',
                    substage: 'src/b.ts',
                    error: new Error('Error type B'),
                    metadata: { filename: 'src/b.ts' },
                },
                {
                    stage: 'FileAnalysisStage',
                    substage: 'src/c.ts',
                    error: new Error('Error type C'),
                    metadata: { filename: 'src/c.ts' },
                },
                {
                    stage: 'FileAnalysisStage',
                    substage: 'src/d.ts',
                    error: new Error('Error type D'),
                    metadata: { filename: 'src/d.ts' },
                },
                {
                    stage: 'FileAnalysisStage',
                    substage: 'src/e.ts',
                    error: new Error('Error type E'),
                    metadata: { filename: 'src/e.ts' },
                },
            ];
            context.changedFiles = [
                { filename: 'src/a.ts' },
                { filename: 'src/b.ts' },
                { filename: 'src/c.ts' },
                { filename: 'src/d.ts' },
                { filename: 'src/e.ts' },
            ] as any;

            await observer.onStageStart(
                'FileAnalysisStage',
                context as CodeReviewPipelineContext,
                observersContext,
            );

            await observer.onStageFinish(
                'FileAnalysisStage',
                context as CodeReviewPipelineContext,
                observersContext,
            );

            // One reason plus a count, NOT three messages glued together.
            // Concatenating produced unreadable run-ons in the UI; the full
            // per-file list is in `partialErrors` metadata, which the UI
            // already renders under "View failed files" (#1568).
            expect(
                mockAutomationExecutionService.updateStageLog,
            ).toHaveBeenCalledWith(
                'stage-log-uuid',
                expect.objectContaining({
                    message: 'Error type A (+4 more issues)',
                }),
            );
        });

        it('should keep message empty when stage finishes without errors', async () => {
            context.errors = [];

            await observer.onStageStart(
                'FileAnalysisStage',
                context as CodeReviewPipelineContext,
                observersContext,
            );

            await observer.onStageFinish(
                'FileAnalysisStage',
                context as CodeReviewPipelineContext,
                observersContext,
            );

            expect(
                mockAutomationExecutionService.updateStageLog,
            ).toHaveBeenCalledWith(
                'stage-log-uuid',
                expect.objectContaining({
                    status: AutomationStatus.SUCCESS,
                    message: '',
                }),
            );
        });
    });

    it('should include visibility in metadata on stage finish', async () => {
        await observer.onStageStart(
            'TestStage',
            context as CodeReviewPipelineContext,
            observersContext,
        );

        await observer.onStageFinish(
            'TestStage',
            context as CodeReviewPipelineContext,
            observersContext,
            { visibility: StageVisibility.PRIMARY },
        );

        expect(
            mockAutomationExecutionService.updateStageLog,
        ).toHaveBeenCalledWith(
            'stage-log-uuid',
            expect.objectContaining({
                metadata: expect.objectContaining({
                    visibility: StageVisibility.PRIMARY,
                }),
            }),
        );
    });

    it('should include visibility in metadata on stage error', async () => {
        await observer.onStageStart(
            'TestStage',
            context as CodeReviewPipelineContext,
            observersContext,
        );

        await observer.onStageError(
            'TestStage',
            new Error('Boom'),
            context as CodeReviewPipelineContext,
            observersContext,
            { visibility: StageVisibility.INTERNAL },
        );

        expect(
            mockAutomationExecutionService.updateStageLog,
        ).toHaveBeenCalledWith(
            'stage-log-uuid',
            expect.objectContaining({
                metadata: expect.objectContaining({
                    visibility: StageVisibility.INTERNAL,
                }),
            }),
        );
    });

    it('should include visibility in metadata on stage skipped', async () => {
        await observer.onStageStart(
            'TestStage',
            context as CodeReviewPipelineContext,
            observersContext,
        );

        await observer.onStageSkipped(
            'TestStage',
            'Reason',
            context as CodeReviewPipelineContext,
            observersContext,
            { visibility: StageVisibility.PRIMARY },
        );

        expect(
            mockAutomationExecutionService.updateStageLog,
        ).toHaveBeenCalledWith(
            'stage-log-uuid',
            expect.objectContaining({
                metadata: expect.objectContaining({
                    visibility: StageVisibility.PRIMARY,
                }),
            }),
        );
    });

    it('should include ignoredFiles in metadata on stage finish if present in context', async () => {
        context.ignoredFiles = Array.from(
            { length: 60 },
            (_, i) => `file-${i}.ts`,
        );

        await observer.onStageStart(
            'FetchChangedFilesStage',
            context as CodeReviewPipelineContext,
            observersContext,
        );

        await observer.onStageFinish(
            'FetchChangedFilesStage',
            context as CodeReviewPipelineContext,
            observersContext,
        );

        expect(
            mockAutomationExecutionService.updateStageLog,
        ).toHaveBeenCalledWith(
            'stage-log-uuid',
            expect.objectContaining({
                metadata: expect.objectContaining({
                    ignoredFiles: expect.arrayContaining([
                        'file-0.ts',
                        'file-49.ts',
                    ]),
                }),
            }),
        );

        // Verify truncation
        const callArgs =
            mockAutomationExecutionService.updateStageLog.mock.calls[0];
        const metadata = callArgs[1].metadata;
        expect(metadata.ignoredFiles).toHaveLength(50);
        expect(metadata.ignoredFiles).not.toContain('file-50.ts');
    });

    it('should include ignoredFiles in metadata on stage skipped if present in context', async () => {
        context.ignoredFiles = ['ignored-file.ts'];

        await observer.onStageStart(
            'FetchChangedFilesStage',
            context as CodeReviewPipelineContext,
            observersContext,
        );

        await observer.onStageSkipped(
            'FetchChangedFilesStage',
            'All files ignored',
            context as CodeReviewPipelineContext,
            observersContext,
        );

        expect(
            mockAutomationExecutionService.updateStageLog,
        ).toHaveBeenCalledWith(
            'stage-log-uuid',
            expect.objectContaining({
                status: AutomationStatus.SKIPPED,
                metadata: expect.objectContaining({
                    ignoredFiles: ['ignored-file.ts'],
                }),
            }),
        );
    });
});
