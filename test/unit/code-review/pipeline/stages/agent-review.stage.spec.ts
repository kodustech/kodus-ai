import { Test, TestingModule } from '@nestjs/testing';
import { AgentReviewStage } from '@/code-review/pipeline/stages/agent-review.stage';
import { ReviewOrchestratorService } from '@/code-review/infrastructure/agents/review-orchestrator.service';
import { ObservabilityService } from '@/core/log/observability.service';
import { AUTOMATION_EXECUTION_SERVICE_TOKEN } from '@/automation/domain/automationExecution/contracts/automation-execution.service';
import { GraphContextService } from '@/code-review/infrastructure/adapters/services/graph/graph-context.service';
import { FeatureGateService } from '@libs/feature-gate';
import { ORGANIZATION_SERVICE_TOKEN } from '@libs/organization/domain/organization/contracts/organization.service.contract';
import { REPOSITORY_SERVICE_TOKEN } from '@/code-review/domain/contracts/RepositoryService.contract';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import { CodeReviewPipelineContext } from '@/code-review/pipeline/context/code-review-pipeline.context';
import { PlatformType } from '@/core/domain/enums';
import { CodeReviewVersion } from '@/core/domain/enums/code-review.enum';

const mockTracedGenerateText = jest.fn();
// Default: run the caller's `exec(model)` so dedup still hits mockTracedGenerateText.
const mockWithStructuredOutputFallback = jest.fn(
    async (_params: any, exec: (model: any) => Promise<any>) =>
        exec({ __mockModel: true }),
) as jest.Mock;
// Dedup + tiebreak now run through the ONE primitive (LLM.run). Mock it to reuse
// the same `mockTracedGenerateText` resolved value the existing tests set — LLM.run
// returns the PARSED object (executor extracts experimental_output/output/object),
// so unwrap it here. A rejection propagates (dedup fail-soft keeps all).
const mockLlmRun = jest.fn(async (..._args: any[]) => {
    const r: any = await mockTracedGenerateText();
    return r?.experimental_output ?? r?.output ?? r?.object;
});

// tracedGenerateText was relocated from the legacy agent-loop to @libs/llm/llm-call
// during the llm migration; mock it there so the stage's dedup LLM call is
// intercepted (preserve the module's other exports, e.g. AGENT_TIMEOUT_MS).
jest.mock('@libs/llm/llm-call', () => ({
    ...jest.requireActual('@libs/llm/llm-call'),
    tracedGenerateText: (...args: any[]) => mockTracedGenerateText(...args),
}));

jest.mock('@libs/llm/byok-to-vercel', () => ({
    withStructuredOutputFallback: (...args: any[]) =>
        mockWithStructuredOutputFallback(...args),
    getModelName: jest.fn().mockReturnValue('test-model'),
    // Off-trial default: undefined override (the stage falls through to the
    // resolved slot / managed default). Split out of byok-to-vercel into
    // byok-defaults and re-exported; the stage calls it before building.
    trialDefaultModel: jest.fn().mockReturnValue(undefined),
    // The model builder the stage calls to construct the LanguageModel.
    buildModelFromSlot: jest.fn().mockReturnValue({ __mockModel: 'byok' }),
    // Platform (non-BYOK) model seam used by the summary/secondary paths.
    buildPlatformModel: jest.fn().mockReturnValue({ __mockModel: 'platform' }),
}));

jest.mock('@libs/llm/llm', () => ({
    LLM: { run: (...args: any[]) => mockLlmRun(...args) },
}));

// The dedup gate is `!slot && !hasManagedModelKey()` — skip (keep all) only when
// there is neither a BYOK slot NOR a managed key. These tests exercise the dedup
// MERGE logic (LLM.run is mocked), not the gate, so force a managed model to be
// "available". Without this the gate reads real env: hasManagedModelKey()'s cloud
// path checks API_FIREWORKS_API_KEY (NOT the API_OPEN_AI_API_KEY the tests set),
// so it passed only via ambient .env and flaked to keep-all when another suite
// left that env unset — surfacing as "expected 3, received 4".
jest.mock('@libs/llm/managed-slot', () => ({
    ...jest.requireActual('@libs/llm/managed-slot'),
    hasManagedModelKey: jest.fn(() => true),
}));

jest.mock('ai', () => ({
    generateText: jest.fn().mockResolvedValue({
        object: { classifications: [] },
        output: { classifications: [] },
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    }),
    Output: { object: jest.fn().mockReturnValue({}) },
    jsonSchema: jest.fn().mockReturnValue({}),
    stepCountIs: () => () => false,
    hasToolCall: () => () => false,
    tool: (opts: any) => opts,
}));

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        error: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
        info: jest.fn(),
    }),
}));

describe('AgentReviewStage', () => {
    let stage: AgentReviewStage;
    let mockOrchestrator: jest.Mocked<ReviewOrchestratorService>;

    const createBaseContext = (
        overrides: Partial<CodeReviewPipelineContext> = {},
    ): CodeReviewPipelineContext =>
        ({
            organizationAndTeamData: {
                organizationId: 'org-123',
                teamId: 'team-456',
            } as any,
            repository: {
                id: 'repo-1',
                name: 'test-repo',
                fullName: 'org/test-repo',
            } as any,
            branch: 'main',
            pullRequest: {
                number: 42,
                title: 'Test PR',
                base: { repo: { fullName: 'org/repo' }, ref: 'main' },
                repository: {} as any,
                isDraft: false,
                stats: {
                    total_additions: 10,
                    total_deletions: 5,
                    total_files: 2,
                    total_lines_changed: 15,
                },
            },
            teamAutomationId: 'team-auto-1',
            origin: 'github',
            action: 'opened',
            platformType: PlatformType.GITHUB,
            codeReviewConfig: {
                codeReviewVersion: CodeReviewVersion.V3_AGENT,
                reviewOptions: { bug: true, security: true, performance: true },
            } as any,
            preparedFileContexts: [],
            validSuggestions: [],
            discardedSuggestions: [],
            correlationId: 'test-correlation-id',
            ...overrides,
        }) as CodeReviewPipelineContext;

    beforeEach(async () => {
        mockOrchestrator = {
            execute: jest.fn().mockResolvedValue({
                suggestions: [
                    {
                        relevantFile: 'src/auth.ts',
                        suggestionContent: 'Missing null check',
                        label: 'bug',
                        severity: 'high',
                        relevantLinesStart: 10,
                        relevantLinesEnd: 15,
                    },
                    {
                        relevantFile: 'src/api.ts',
                        suggestionContent: 'XSS vulnerability',
                        label: 'security',
                        severity: 'critical',
                        relevantLinesStart: 20,
                        relevantLinesEnd: 25,
                    },
                ],
                agentResults: [
                    {
                        agentName: 'bug-agent',
                        suggestions: [{}],
                        turnsUsed: 3,
                        durationMs: 1000,
                    },
                    {
                        agentName: 'security-agent',
                        suggestions: [{}],
                        turnsUsed: 5,
                        durationMs: 2000,
                    },
                ],
                totalDurationMs: 2500,
            }),
        } as any;

        const module: TestingModule = await Test.createTestingModule({
            providers: [
                AgentReviewStage,
                {
                    provide: ReviewOrchestratorService,
                    useValue: mockOrchestrator,
                },
                {
                    provide: ObservabilityService,
                    useValue: {
                        runInSpan: jest.fn((_name: string, fn: any) => fn()),
                        recordAgentRunUsage: jest.fn(),
                    },
                },
                {
                    provide: AUTOMATION_EXECUTION_SERVICE_TOKEN,
                    useValue: {
                        updateCodeReview: jest.fn(),
                        findLatestStageLog: jest.fn(),
                        updateStageLog: jest.fn(),
                    },
                },
                {
                    provide: GraphContextService,
                    useValue: {
                        generateContext: jest.fn().mockResolvedValue(''),
                        generateContextLegacy: jest.fn().mockResolvedValue(''),
                    },
                },
                {
                    provide: REPOSITORY_SERVICE_TOKEN,
                    useValue: {
                        findOrCreate: jest.fn(),
                        findForConnection: jest.fn(),
                        updateStatus: jest.fn(),
                    },
                },
                {
                    // HEAVY is an alpha-gated opt-in; default the gate to OFF so
                    // these tests exercise the normal review path.
                    provide: FeatureGateService,
                    useValue: {
                        isEnabled: jest.fn().mockResolvedValue(false),
                    },
                },
                {
                    provide: ORGANIZATION_SERVICE_TOKEN,
                    useValue: {
                        getReleaseTrack: jest.fn().mockResolvedValue('beta'),
                    },
                },
                {
                    // Cross-repo context (#1576): linkedRepositories resolution.
                    // Default empty list → feature stays off for these unit tests.
                    provide: CodeManagementService,
                    useValue: {
                        getRepositories: jest.fn().mockResolvedValue([]),
                        getCloneParams: jest.fn().mockResolvedValue(null),
                    },
                },
            ],
        }).compile();

        stage = module.get<AgentReviewStage>(AgentReviewStage);
    });

    describe('guard conditions', () => {
        it('should run self-contained (no tools) when no sandbox handle', async () => {
            // Previously this stage short-circuited when the sandbox was
            // missing. It now falls back to self-contained mode so trial
            // reviews and accounts without a GitHub integration still get
            // a (reduced-context) review instead of being silently skipped.
            const context = createBaseContext({
                changedFiles: [{ filename: 'src/index.ts' } as any],
                sandboxHandle: undefined,
            });

            await (stage as any).executeStage(context);

            expect(mockOrchestrator.execute).toHaveBeenCalledTimes(1);
            const call = mockOrchestrator.execute.mock.calls[0][0];
            expect(call.remoteCommands).toBeUndefined();
        });
    });

    describe('execution', () => {
        it('should call orchestrator with correct input', async () => {
            const changedFiles = [
                { filename: 'src/auth.ts', patch: '+code' } as any,
                { filename: 'src/api.ts', patch: '+more code' } as any,
            ];

            const context = createBaseContext({
                changedFiles,
                sandboxHandle: {
                    remoteCommands: {
                        grep: jest.fn(),
                        read: jest.fn(),
                        listDir: jest.fn(),
                    },
                    cleanup: jest.fn(),
                    type: 'e2b' as const,
                    sandboxId: 'mock-sandbox-id',
                    repoDir: '/home/user/repo',
                    run: jest.fn().mockResolvedValue({
                        stdout: '',
                        stderr: '',
                        exitCode: 0,
                    }),
                    readFile: jest.fn().mockResolvedValue(''),
                    writeFile: jest.fn().mockResolvedValue(undefined),
                },
                codeReviewConfig: {
                    codeReviewVersion: CodeReviewVersion.V3_AGENT,
                    reviewOptions: {
                        bug: true,
                        security: true,
                        performance: false,
                    },
                    languageResultPrompt: 'pt-BR',
                } as any,
            });

            await (stage as any).executeStage(context);

            expect(mockOrchestrator.execute).toHaveBeenCalledWith(
                expect.objectContaining({
                    prNumber: 42,
                    changedFiles,
                    languageResultPrompt: 'pt-BR',
                    reviewOptions: {
                        bug: true,
                        security: true,
                        performance: false,
                    },
                }),
            );
        });

        it('passes the parsed call graph JSON to the orchestrator for file ranking', async () => {
            const graphJson = {
                nodes: [
                    {
                        qualified_name: 'src/auth.ts::login',
                        file_path: 'src/auth.ts',
                    },
                ],
                edges: [
                    {
                        kind: 'CALLS',
                        source_qualified: 'src/api.ts::handle',
                        target_qualified: 'src/auth.ts::login',
                    },
                ],
            };
            const graphContext = (stage as any).graphContext;
            graphContext.generateContextLegacy = jest
                .fn()
                .mockResolvedValue('graph context');
            graphContext.readGraphJson = jest.fn().mockResolvedValue(graphJson);

            const context = createBaseContext({
                changedFiles: [
                    { filename: 'src/auth.ts', patch: '+code' } as any,
                    { filename: 'src/api.ts', patch: '+more code' } as any,
                ],
                sandboxHandle: {
                    remoteCommands: {
                        grep: jest.fn(),
                        read: jest.fn(),
                        listDir: jest.fn(),
                    },
                    cleanup: jest.fn(),
                    type: 'e2b' as const,
                    sandboxId: 'mock-sandbox-id',
                    repoDir: '/home/user/repo',
                    run: jest.fn().mockResolvedValue({
                        stdout: '',
                        stderr: '',
                        exitCode: 0,
                    }),
                    readFile: jest.fn().mockResolvedValue(''),
                    writeFile: jest.fn().mockResolvedValue(undefined),
                },
            });

            await (stage as any).executeStage(context);

            expect(mockOrchestrator.execute).toHaveBeenCalledWith(
                expect.objectContaining({ callGraphJson: graphJson }),
            );
        });

        it('should group suggestions by file into fileAnalysisResults', async () => {
            const changedFiles = [
                { filename: 'src/auth.ts' } as any,
                { filename: 'src/api.ts' } as any,
            ];

            const context = createBaseContext({
                changedFiles,
                sandboxHandle: {
                    remoteCommands: {
                        grep: jest.fn(),
                        read: jest.fn(),
                        listDir: jest.fn(),
                    },
                    cleanup: jest.fn(),
                    type: 'e2b' as const,
                    sandboxId: 'mock-sandbox-id',
                    repoDir: '/home/user/repo',
                    run: jest.fn().mockResolvedValue({
                        stdout: '',
                        stderr: '',
                        exitCode: 0,
                    }),
                    readFile: jest.fn().mockResolvedValue(''),
                    writeFile: jest.fn().mockResolvedValue(undefined),
                },
            });

            const result = await (stage as any).executeStage(context);

            expect(result.fileAnalysisResults).toHaveLength(2);

            const authResult = result.fileAnalysisResults.find(
                (r: any) => r.file.filename === 'src/auth.ts',
            );
            expect(authResult.validSuggestionsToAnalyze).toHaveLength(1);
            expect(authResult.validSuggestionsToAnalyze[0].label).toBe('bug');

            const apiResult = result.fileAnalysisResults.find(
                (r: any) => r.file.filename === 'src/api.ts',
            );
            expect(apiResult.validSuggestionsToAnalyze).toHaveLength(1);
            expect(apiResult.validSuggestionsToAnalyze[0].label).toBe(
                'security',
            );
        });
    });

    // The orchestrator is the review's last reader of the checkout (#2628).
    describe('sandbox release', () => {
        const contextWithSandbox = (cleanup: jest.Mock) =>
            createBaseContext({
                changedFiles: [
                    { filename: 'src/auth.ts' } as any,
                    { filename: 'src/api.ts' } as any,
                ],
                sandboxHandle: {
                    remoteCommands: {
                        grep: jest.fn(),
                        read: jest.fn(),
                        listDir: jest.fn(),
                    },
                    cleanup,
                    type: 'e2b' as const,
                    sandboxId: 'mock-sandbox-id',
                    repoDir: '/home/user/repo',
                    run: jest.fn().mockResolvedValue({
                        stdout: '',
                        stderr: '',
                        exitCode: 0,
                    }),
                    readFile: jest.fn().mockResolvedValue(''),
                    writeFile: jest.fn().mockResolvedValue(undefined),
                },
            });

        it('releases the sandbox once the orchestrator returns', async () => {
            const steps: string[] = [];
            const cleanup = jest.fn(async () => {
                steps.push('release');
            });
            const execute = mockOrchestrator.execute.getMockImplementation()!;
            mockOrchestrator.execute.mockImplementationOnce(async (input) => {
                steps.push('orchestrator');
                return execute(input);
            });

            const result = await (stage as any).executeStage(
                contextWithSandbox(cleanup),
            );

            expect(steps).toEqual(['orchestrator', 'release']);
            expect(result.fileAnalysisResults).toHaveLength(2);
        });

        it('releases the sandbox when the orchestrator fails', async () => {
            const cleanup = jest.fn().mockResolvedValue(undefined);
            mockOrchestrator.execute.mockRejectedValueOnce(
                new Error('model not found'),
            );

            const result = await (stage as any).executeStage(
                contextWithSandbox(cleanup),
            );

            expect(cleanup).toHaveBeenCalledTimes(1);
            expect(result.errors).toEqual([
                expect.objectContaining({ stage: 'AgentReviewStage' }),
            ]);
        });

        // On the local provider the release deletes the clone; the comments
        // must not wait for it
        it('does not wait for the release to finish the stage', async () => {
            const cleanup = jest.fn(() => new Promise<void>(() => {}));

            const result = await (stage as any).executeStage(
                contextWithSandbox(cleanup),
            );

            expect(cleanup).toHaveBeenCalledTimes(1);
            expect(result.fileAnalysisResults).toHaveLength(2);
        });

        // The runs share the PR's sandbox: the executor releases it after
        // the last one.
        it.each(['native', 'auxiliary'] as const)(
            'an Ultra %s pass leaves the sandbox to the executor',
            async (scope) => {
                const cleanup = jest.fn().mockResolvedValue(undefined);

                await (stage as any).reviewPass(contextWithSandbox(cleanup), {
                    scope,
                    collect: jest.fn(),
                });

                expect(mockOrchestrator.execute).toHaveBeenCalled();
                expect(cleanup).not.toHaveBeenCalled();
            },
        );

        // Two builds on one checkout overwrite `.kodus-graph/*` and re-clone
        // `_linked/<slug>` under each other.
        it("an Ultra review's passes build the call graph and linked repositories once", async () => {
            const graph = (stage as any).graphContext.generateContextLegacy;
            const linked = jest.spyOn(
                stage as any,
                'resolveLinkedRepoAccessWithGate',
            );
            const context = contextWithSandbox(jest.fn());
            const shared = {};

            await Promise.all(
                (['native', 'native', 'auxiliary'] as const).map((scope) =>
                    (stage as any).reviewPass(context, {
                        scope,
                        shared,
                        collect: jest.fn(),
                    }),
                ),
            );

            expect(graph).toHaveBeenCalledTimes(1);
            expect(linked).toHaveBeenCalledTimes(1);
        });

        it('keeps the review when the release fails', async () => {
            const cleanup = jest
                .fn()
                .mockRejectedValue(new Error('mongo down'));

            const result = await (stage as any).executeStage(
                contextWithSandbox(cleanup),
            );

            expect(cleanup).toHaveBeenCalledTimes(1);
            expect(result.fileAnalysisResults).toHaveLength(2);
            expect(result.errors ?? []).toEqual([]);
        });
    });

    describe('kody rules severity', () => {
        it('should use severity from the Kody Rule, not from the LLM or classifier', async () => {
            // Orchestrator returns a finding with ruleUuid and a LOW severity
            // (whatever the LLM decided). The stage should override it with
            // the severity from the matched Kody Rule (HIGH).
            mockOrchestrator.execute.mockResolvedValue({
                suggestions: [
                    {
                        relevantFile: 'src/auth.ts',
                        suggestionContent:
                            'Violates rule: must use strict null checks',
                        label: 'kody_rules',
                        severity: 'low', // LLM's opinion — should be ignored
                        brokenKodyRulesIds: ['rule-uuid-123'],
                        relevantLinesStart: 10,
                        relevantLinesEnd: 15,
                    },
                ],
                agentResults: [
                    {
                        agentName: 'kody-rules-agent',
                        suggestions: [{}],
                        turnsUsed: 3,
                        durationMs: 1000,
                    },
                ],
                failures: [],
                incomplete: [],
                totalDurationMs: 1000,
                warnings: [],
            });

            const context = createBaseContext({
                changedFiles: [{ filename: 'src/auth.ts' } as any],
                sandboxHandle: {
                    remoteCommands: {
                        grep: jest.fn(),
                        read: jest.fn(),
                        listDir: jest.fn(),
                    },
                    cleanup: jest.fn(),
                    type: 'e2b' as const,
                    sandboxId: 'mock-sandbox-id',
                    repoDir: '/home/user/repo',
                    run: jest.fn().mockResolvedValue({
                        stdout: '',
                        stderr: '',
                        exitCode: 0,
                    }),
                    readFile: jest.fn().mockResolvedValue(''),
                    writeFile: jest.fn().mockResolvedValue(undefined),
                },
                codeReviewConfig: {
                    codeReviewVersion: CodeReviewVersion.V3_AGENT,
                    reviewOptions: {
                        bug: true,
                        security: true,
                        performance: true,
                    },
                    kodyRules: [
                        {
                            uuid: 'rule-uuid-123',
                            title: 'Strict null checks',
                            severityLevel: 'high',
                            severity: 'high',
                            status: 'active',
                            type: 'standard',
                        },
                    ],
                } as any,
            });

            const result = await (stage as any).executeStage(context);

            const suggestion =
                result.fileAnalysisResults[0].validSuggestionsToAnalyze[0];
            expect(suggestion.severity).toBe('high');
            expect(suggestion.brokenKodyRulesIds).toEqual(['rule-uuid-123']);
        });
    });

    /**
     * The stage returns rather than throwing, so nothing downstream sees a
     * thrown error — everything it knows about a bad run has to be in
     * `context.errors`. An empty errors array on a run that produced no
     * suggestions is read downstream as "the code is clean" and auto-approves
     * the PR, which is how a dead LLM provider shipped as a green review
     * (#1568).
     */
    describe('failure reporting', () => {
        const contextWithFiles = () =>
            createBaseContext({
                changedFiles: [{ filename: 'src/index.ts' } as any],
            });

        it('classifies the failure so the PR comment can name the cause', async () => {
            mockOrchestrator.execute.mockRejectedValue(
                Object.assign(new Error('model not found'), {
                    statusCode: 404,
                }),
            );

            const result = await (stage as any).executeStage(
                contextWithFiles(),
            );

            expect(result.lastReviewError?.friendlyMessage).toBeTruthy();
        });

        it('records a partial error when a core agent hit its budget ceiling', async () => {
            mockOrchestrator.execute.mockResolvedValue({
                suggestions: [],
                agentResults: [],
                failures: [],
                incomplete: [
                    {
                        agentName: 'generalist',
                        category: 'generalist',
                        finishReason: 'timeout',
                        suggestionsFound: 0,
                        durationMs: 1_800_000,
                    },
                ],
                totalDurationMs: 1_800_000,
                warnings: [],
            } as any);

            const result = await (stage as any).executeStage(
                contextWithFiles(),
            );

            expect(result.errors).toHaveLength(1);
            expect(result.errors[0].severity).toBe('partial');
            expect(result.errors[0].metadata.finishReason).toBe('timeout');
        });

        it('ignores a truncated kody-rules agent — auxiliary, not review-gating', async () => {
            mockOrchestrator.execute.mockResolvedValue({
                suggestions: [],
                agentResults: [],
                failures: [],
                incomplete: [
                    {
                        agentName: 'kody-rules',
                        category: 'kody_rules',
                        finishReason: 'max-steps',
                        suggestionsFound: 0,
                        durationMs: 1000,
                    },
                ],
                totalDurationMs: 1000,
                warnings: [],
            } as any);

            const result = await (stage as any).executeStage(
                contextWithFiles(),
            );

            expect(result.errors ?? []).toHaveLength(0);
        });
    });

    describe('writeAgentTrace - race condition (Bug 2)', () => {
        let mockAutomationService: any;

        beforeEach(() => {
            mockAutomationService = (stage as any).automationExecutionService;
            mockAutomationService.updateCodeReview.mockReset();
            mockAutomationService.findLatestStageLog.mockReset();
            mockAutomationService.updateStageLog.mockReset();
        });

        const makeEvent = (status: string, overrides: any = {}) => ({
            agentName: 'generalist-review-agent',
            agentCategory: 'generalist',
            status,
            ...overrides,
        });

        it('started event should call updateCodeReview (create)', async () => {
            mockAutomationService.updateCodeReview.mockResolvedValue({
                execution: { uuid: 'exec-1' },
                stageLog: { uuid: 'log-1' },
            });

            await (stage as any).writeAgentTrace(
                'exec-1',
                42,
                'repo-1',
                'AgentReview::generalist',
                makeEvent('started'),
                'Agent — investigating...',
                new Map(),
            );

            expect(
                mockAutomationService.updateCodeReview,
            ).toHaveBeenCalledTimes(1);
            expect(
                mockAutomationService.findLatestStageLog,
            ).not.toHaveBeenCalled();
        });

        it('non-started event with existing record should update via updateStageLog', async () => {
            mockAutomationService.findLatestStageLog.mockResolvedValue({
                uuid: 'existing-log-1',
                metadata: {},
            });

            await (stage as any).writeAgentTrace(
                'exec-1',
                42,
                'repo-1',
                'AgentReview::generalist',
                makeEvent('batch_started', {
                    batchIndex: 1,
                    batchTotal: 2,
                    batchFiles: 3,
                }),
                'Agent batch 1/2 — starting (3 files)',
                new Map(),
            );

            expect(
                mockAutomationService.findLatestStageLog,
            ).toHaveBeenCalledWith('exec-1', 'AgentReview::generalist');
            expect(mockAutomationService.updateStageLog).toHaveBeenCalledWith(
                'existing-log-1',
                expect.objectContaining({ status: 'in_progress' }),
            );
            expect(
                mockAutomationService.updateCodeReview,
            ).not.toHaveBeenCalled();
        });

        it('non-started event with NO existing record should skip fallback (fix)', async () => {
            mockAutomationService.findLatestStageLog.mockResolvedValue(null);

            await (stage as any).writeAgentTrace(
                'exec-1',
                42,
                'repo-1',
                'AgentReview::generalist',
                makeEvent('batch_started', {
                    batchIndex: 1,
                    batchTotal: 2,
                    batchFiles: 3,
                }),
                'Agent batch 1/2 — starting (3 files)',
                new Map(),
            );

            // After fix: no fallback creation — prevents orphaned records
            expect(
                mockAutomationService.updateCodeReview,
            ).not.toHaveBeenCalled();
            expect(mockAutomationService.updateStageLog).not.toHaveBeenCalled();
        });

        it('race condition: batch_started then started creates only one record', async () => {
            mockAutomationService.findLatestStageLog.mockResolvedValue(null);
            mockAutomationService.updateCodeReview.mockResolvedValue({
                execution: { uuid: 'exec-1' },
                stageLog: { uuid: 'log-1' },
            });

            const toolCalls = new Map();

            // batch_started fires first — findLatestStageLog returns null,
            // but after fix it skips fallback (no orphaned record)
            await (stage as any).writeAgentTrace(
                'exec-1',
                42,
                'repo-1',
                'AgentReview::generalist',
                makeEvent('batch_started', {
                    batchIndex: 1,
                    batchTotal: 2,
                    batchFiles: 3,
                }),
                'Agent batch 1/2 — starting (3 files)',
                toolCalls,
            );

            // started fires second — creates the record via updateCodeReview
            await (stage as any).writeAgentTrace(
                'exec-1',
                42,
                'repo-1',
                'AgentReview::generalist',
                makeEvent('started'),
                'Agent — investigating...',
                toolCalls,
            );

            // After fix: only 1 record created (by started), no orphan
            expect(
                mockAutomationService.updateCodeReview,
            ).toHaveBeenCalledTimes(1);
            expect(
                mockAutomationService.updateCodeReview.mock.calls[0][1].status,
            ).toBe('in_progress');
        });

        it('terminal event (completed) with NO existing record should still create via fallback', async () => {
            mockAutomationService.findLatestStageLog.mockResolvedValue(null);
            mockAutomationService.updateCodeReview.mockResolvedValue({
                execution: { uuid: 'exec-1' },
                stageLog: { uuid: 'log-1' },
            });

            await (stage as any).writeAgentTrace(
                'exec-1',
                42,
                'repo-1',
                'AgentReview::generalist',
                makeEvent('completed', { findings: 5, durationMs: 3000 }),
                'Agent — 5 findings 3.0s',
                new Map(),
            );

            // Terminal events must create a record even when no existing log found
            expect(
                mockAutomationService.updateCodeReview,
            ).toHaveBeenCalledTimes(1);
            expect(
                mockAutomationService.updateCodeReview.mock.calls[0][1].status,
            ).toBe('success');
        });

        it('terminal event (error) with NO existing record should still create via fallback', async () => {
            mockAutomationService.findLatestStageLog.mockResolvedValue(null);
            mockAutomationService.updateCodeReview.mockResolvedValue({
                execution: { uuid: 'exec-1' },
                stageLog: { uuid: 'log-1' },
            });

            await (stage as any).writeAgentTrace(
                'exec-1',
                42,
                'repo-1',
                'AgentReview::generalist',
                makeEvent('error', {
                    errorMessage: 'timeout',
                    finishReason: 'timeout',
                }),
                'Agent — failed 5.0s (timeout)',
                new Map(),
            );

            expect(
                mockAutomationService.updateCodeReview,
            ).toHaveBeenCalledTimes(1);
            expect(
                mockAutomationService.updateCodeReview.mock.calls[0][1].status,
            ).toBe('error');
        });
    });

    describe('deduplicateSuggestions - NaN index handling (three-layer protection)', () => {
        const makeSuggestions = (count: number) =>
            Array.from({ length: count }, (_, i) => ({
                relevantFile: `src/file-${i}.ts`,
                suggestionContent: `Suggestion ${i}`,
                label: 'bug',
                severity: 'high',
                relevantLinesStart: i * 10,
                relevantLinesEnd: i * 10 + 5,
                oneSentenceSummary: `Summary ${i}`,
            }));

        beforeEach(() => {
            mockTracedGenerateText.mockReset();
            mockWithStructuredOutputFallback.mockReset();
            // mockReset clears the default implementation — restore the
            // exec-forwarding behavior both secondary paths rely on.
            mockWithStructuredOutputFallback.mockImplementation(
                async (_params: any, exec: (model: any) => Promise<any>) =>
                    exec({ __mockModel: true }),
            );
        });

        it('Layer 2: should preserve valid duplicates when keep is invalid', async () => {
            const suggestions = makeSuggestions(3);

            mockTracedGenerateText.mockResolvedValue({
                object: {
                    groups: [{ keep: NaN, duplicates: [0, 2] }],
                    unique: [],
                },
                usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
            });

            const origKey = process.env.API_OPEN_AI_API_KEY;
            process.env.API_OPEN_AI_API_KEY = 'test-key';

            try {
                const result = await (stage as any).deduplicateSuggestions(
                    suggestions,
                    42,
                );

                // keep=NaN → invalid, dup 0 and 2 preserved via Layer 2
                // suggestion 1 unclassified → preserved via Layer 3
                expect(result.suggestions).toHaveLength(3);
                const filenames = result.suggestions.map(
                    (s: any) => s.relevantFile,
                );
                expect(filenames).toContain('src/file-0.ts');
                expect(filenames).toContain('src/file-1.ts');
                expect(filenames).toContain('src/file-2.ts');
            } finally {
                if (origKey === undefined) {
                    delete process.env.API_OPEN_AI_API_KEY;
                } else {
                    process.env.API_OPEN_AI_API_KEY = origKey;
                }
            }
        });

        it('Layer 3: should keep all suggestions when all dedup indices are invalid', async () => {
            const suggestions = makeSuggestions(3);

            mockTracedGenerateText.mockResolvedValue({
                object: {
                    groups: [
                        { keep: NaN, duplicates: [NaN] },
                        { keep: NaN, duplicates: [NaN] },
                    ],
                    unique: [NaN],
                },
                usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
            });

            const origKey = process.env.API_OPEN_AI_API_KEY;
            process.env.API_OPEN_AI_API_KEY = 'test-key';

            try {
                const result = await (stage as any).deduplicateSuggestions(
                    suggestions,
                    42,
                );

                // Layer 3: all indices invalid → addedIndices empty → all suggestions preserved
                expect(result.suggestions).toHaveLength(3);
                expect(result.trace.status).toBe('success');
            } finally {
                if (origKey === undefined) {
                    delete process.env.API_OPEN_AI_API_KEY;
                } else {
                    process.env.API_OPEN_AI_API_KEY = origKey;
                }
            }
        });

        it('should not emit duplicate suggestions when index appears in both unique and group duplicates', async () => {
            const suggestions = makeSuggestions(3);

            mockTracedGenerateText.mockResolvedValue({
                object: {
                    groups: [{ keep: NaN, duplicates: [0, 1] }],
                    unique: [0],
                },
                usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
            });

            const origKey = process.env.API_OPEN_AI_API_KEY;
            process.env.API_OPEN_AI_API_KEY = 'test-key';

            try {
                const result = await (stage as any).deduplicateSuggestions(
                    suggestions,
                    42,
                );

                // unique[0] + Layer 2 dup 1 + unclassified 2, and index 0
                // (both unique and a duplicate) emitted only once.
                const filenames = result.suggestions.map(
                    (s: any) => s.relevantFile,
                );
                expect(filenames.sort()).toEqual([
                    'src/file-0.ts',
                    'src/file-1.ts',
                    'src/file-2.ts',
                ]);
            } finally {
                if (origKey === undefined) {
                    delete process.env.API_OPEN_AI_API_KEY;
                } else {
                    process.env.API_OPEN_AI_API_KEY = origKey;
                }
            }
        });

        it('should not emit duplicate when valid group keep overlaps with Layer 2 fallback', async () => {
            const suggestions = makeSuggestions(2);

            // Invalid group adds dup 0 via Layer 2, then valid group keeps 0 again
            mockTracedGenerateText.mockResolvedValue({
                object: {
                    groups: [
                        { keep: NaN, duplicates: [0] },
                        { keep: 0, duplicates: [1] },
                    ],
                    unique: [],
                },
                usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
            });

            const origKey = process.env.API_OPEN_AI_API_KEY;
            process.env.API_OPEN_AI_API_KEY = 'test-key';

            try {
                const result = await (stage as any).deduplicateSuggestions(
                    suggestions,
                    42,
                );

                // Layer 2 adds suggestion 0 (from NaN group dup).
                // Valid group { keep: 0 } should skip (already added).
                // Layer 3: suggestion 1 classified as dup by valid group → not added.
                // Result: only suggestion 0.
                const filenames = result.suggestions.map(
                    (s: any) => s.relevantFile,
                );
                expect(
                    filenames.filter((f: string) => f === 'src/file-0.ts'),
                ).toHaveLength(1);
            } finally {
                if (origKey === undefined) {
                    delete process.env.API_OPEN_AI_API_KEY;
                } else {
                    process.env.API_OPEN_AI_API_KEY = origKey;
                }
            }
        });
    });
});
