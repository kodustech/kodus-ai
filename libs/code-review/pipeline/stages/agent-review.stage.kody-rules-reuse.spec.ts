import { frozenContext } from '../../../../test/fixtures/frozen-pipeline-context';
import { AgentReviewStage } from './agent-review.stage';
import { CodeReviewPipelineContext } from '../context/code-review-pipeline.context';
import { LLM } from '@libs/llm/llm';
import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import { DeliveryStatus } from '@libs/platformData/domain/pullRequests/enums/deliveryStatus.enum';
import {
    KODY_RULES_REUSE_STAGE_NAME,
    KodyRulesReuseService,
} from '../services/kody-rules-reuse.service';

/**
 * #2412: a plain `@kody review` after a review whose generalist failed does
 * not run the Kody Rules again when the failed attempt checked them all on
 * the same commit and delivered what they found.
 */
jest.mock(
    '@libs/code-review/infrastructure/agents/engine/classify-severity',
    () => ({ classifySeverity: jest.fn().mockResolvedValue(new Map()) }),
);
jest.mock(
    '@libs/code-review/infrastructure/agents/engine/format-suggestion-content',
    () => ({ formatSuggestionContent: jest.fn().mockResolvedValue(new Map()) }),
);
jest.mock('@libs/llm/managed-slot', () => {
    const actual = jest.requireActual('@libs/llm/managed-slot');
    return { ...actual, hasManagedModelKey: jest.fn(() => false) };
});

const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

/** Executions, their stage rows and the saved suggestions, in memory. */
const makeStore = () => {
    const executions: Array<{
        uuid: string;
        status: AutomationStatus;
        createdAt: Date;
    }> = [];
    const rows: Array<{
        uuid: string;
        executionUuid: string;
        stageName: string;
        status: AutomationStatus;
        metadata: any;
        createdAt: Date;
    }> = [];
    const suggestions: any[] = [];

    const automationExecutionService = {
        findLatestStageLog: jest.fn().mockResolvedValue(null),
        updateCodeReview: jest.fn(
            async (
                filter: any,
                data: any,
                _message: string,
                stageName: string,
                metadata: any,
            ) => {
                const row = {
                    uuid: `row-${rows.length + 1}`,
                    executionUuid: filter.uuid,
                    stageName,
                    status: data.status,
                    metadata,
                    createdAt: new Date(),
                };
                rows.push(row);
                return { stageLog: { uuid: row.uuid } };
            },
        ),
        updateStageLog: jest.fn(async (uuid: string, data: any) => {
            Object.assign(
                rows.find((r) => r.uuid === uuid),
                data,
            );
        }),
        findSuccessfulStageLogs: jest.fn(
            async (executionUuid: string, stageName: string) =>
                rows
                    .filter(
                        (r) =>
                            r.executionUuid === executionUuid &&
                            r.stageName === stageName &&
                            r.status === AutomationStatus.SUCCESS,
                    )
                    .reverse(),
        ),
        findPreviousPullRequestExecution: jest.fn(
            async (params: { excludeUuid: string; before?: Date }) =>
                executions
                    .filter(
                        (e) =>
                            e.uuid !== params.excludeUuid &&
                            (!params.before || e.createdAt < params.before),
                    )
                    .sort(
                        (a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
                    )[0] ?? null,
        ),
    };
    const pullRequestsService = {
        findByNumberAndRepositoryId: jest.fn(async () => ({
            files: [{ suggestions }],
            prLevelSuggestions: [],
        })),
    };

    let clock = Date.parse('2026-12-01T10:00:00Z');
    const startExecution = (uuid: string) => {
        const execution = {
            uuid,
            status: AutomationStatus.IN_PROGRESS,
            createdAt: new Date((clock += 60_000)),
        };
        executions.push(execution);
        return execution;
    };

    return {
        executions,
        rows,
        suggestions,
        automationExecutionService,
        pullRequestsService,
        startExecution,
    };
};

const makeStage = (store: ReturnType<typeof makeStore>) => {
    const reviewOrchestrator = { execute: jest.fn() };
    const stage = new AgentReviewStage(
        store.automationExecutionService as any,
        { findForConnection: jest.fn().mockResolvedValue(null) } as any,
        reviewOrchestrator as any,
        {
            runLLMInSpan: jest.fn(async ({ runFn }: any) => runFn?.()),
        } as any,
        {
            generateContext: jest.fn(),
            generateContextLegacy: jest.fn(),
        } as any,
        { isEnabled: jest.fn().mockResolvedValue(false) } as any,
        { getReleaseTrack: jest.fn().mockResolvedValue('stable') } as any,
        {
            getRepositories: jest.fn().mockResolvedValue([]),
            getCloneParams: jest.fn().mockResolvedValue(null),
        } as any,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        new KodyRulesReuseService(
            store.automationExecutionService as any,
            store.pullRequestsService as any,
        ),
    );
    return { stage, reviewOrchestrator };
};

const makeContext = (
    execution: { uuid: string; createdAt: Date },
    over: Record<string, unknown> = {},
) =>
    frozenContext({
        origin: 'command',
        teamAutomationId: 'ta-1',
        organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' },
        repository: { id: 'repo-1', name: 'repo-1' },
        pullRequest: { number: 7, head: { sha: HEAD }, base: { ref: 'main' } },
        prAllCommits: [{ sha: HEAD }],
        platformType: 'GITHUB',
        changedFiles: [{ filename: 'src/user.ts' }],
        codeReviewConfig: {
            reviewOptions: {},
            resolvedModelSlot: { provider: 'openai', model: 'gpt-4o-mini' },
            kodyRules: [
                { uuid: 'rule-1', status: 'active', rule: 'No console.log' },
            ],
        },
        pipelineMetadata: { lastExecution: { ...execution } },
        validSuggestions: [],
        discardedSuggestions: [],
        errors: [],
        ...over,
    }) as any as CodeReviewPipelineContext;

/** The rules answer on every shard; the generalist fails on quota. */
const rulesOkGeneralistFails = async (input: any) => ({
    suggestions: [],
    agentResults: (input.kodyRules ?? []).length
        ? [
              {
                  agentName: 'kodus-rules-review-agent',
                  suggestions: [{ label: 'kody_rules' }],
                  turnsUsed: 4,
                  durationMs: 1,
                  shardsRun: 4,
                  shardsErrored: 0,
                  evidenceSkipped: 0,
              },
          ]
        : [],
    failures: [
        {
            agentName: 'generalist',
            category: 'generalist',
            error: new Error('Failed after 4 attempts: quota exceeded'),
            durationMs: 0,
        },
    ],
    incomplete: [],
    warnings: [],
});

let runSpy: jest.SpyInstance;
beforeEach(() => {
    runSpy = jest
        .spyOn(LLM, 'run')
        .mockResolvedValue({ groups: [], unique: [] } as any);
});
afterEach(() => {
    runSpy?.mockRestore();
    jest.clearAllMocks();
});

const marksOf = (store: ReturnType<typeof makeStore>, uuid: string) =>
    store.rows.filter(
        (r) =>
            r.executionUuid === uuid &&
            r.stageName === KODY_RULES_REUSE_STAGE_NAME,
    );

/** What the comment stages store for an attempt's inline rule finding. */
const deliverRuleFinding = (
    store: ReturnType<typeof makeStore>,
    executionId: string,
    deliveryStatus = DeliveryStatus.SENT,
) => {
    store.suggestions.push({
        label: 'kody_rules',
        executionId,
        deliveryStatus,
    });
    for (const stageName of [
        'CreatePrLevelCommentsStage',
        'CreateFileCommentsStage',
    ]) {
        store.rows.push({
            uuid: `${stageName}-${executionId}`,
            executionUuid: executionId,
            stageName,
            status: AutomationStatus.SUCCESS,
            metadata: { suggestionsSaved: true },
            createdAt: new Date(),
        });
    }
};

describe('AgentReviewStage — Kody Rules reuse on a retry (#2412)', () => {
    it('runs the rules once across three failed attempts on the same commit', async () => {
        const store = makeStore();
        const { stage, reviewOrchestrator } = makeStage(store);
        reviewOrchestrator.execute.mockImplementation(rulesOkGeneralistFails);

        // Attempt 1: rules OK, generalist fails.
        const first = store.startExecution('exec-1');
        await (stage as any).executeStage(
            makeContext(first, { origin: 'pull_request' }),
        );
        expect(
            reviewOrchestrator.execute.mock.calls[0][0].kodyRules,
        ).toHaveLength(1);
        expect(marksOf(store, 'exec-1')).toEqual([
            expect.objectContaining({
                status: AutomationStatus.SUCCESS,
                metadata: expect.objectContaining({
                    headSha: HEAD,
                    ruleFindings: 1,
                }),
            }),
        ]);
        first.status = AutomationStatus.ERROR;
        deliverRuleFinding(store, 'exec-1');

        // Attempt 2: plain `@kody review`, same commit — no rule call.
        const second = store.startExecution('exec-2');
        const secondOut = await (stage as any).executeStage(
            makeContext(second),
        );
        expect(reviewOrchestrator.execute.mock.calls[1][0].kodyRules).toEqual(
            [],
        );
        expect(secondOut.kodyRulesReusedFrom).toBe('exec-1');
        // The config keeps the rules: severity and anchoring read them.
        expect(secondOut.codeReviewConfig.kodyRules).toHaveLength(1);
        expect(marksOf(store, 'exec-2')).toEqual([
            expect.objectContaining({
                status: AutomationStatus.SUCCESS,
                metadata: expect.objectContaining({
                    headSha: HEAD,
                    ruleFindings: 1,
                    reusedFrom: 'exec-1',
                }),
            }),
        ]);
        second.status = AutomationStatus.ERROR;

        // Attempt 3 reuses through the second's mark.
        const third = store.startExecution('exec-3');
        const thirdOut = await (stage as any).executeStage(makeContext(third));
        expect(reviewOrchestrator.execute.mock.calls[2][0].kodyRules).toEqual(
            [],
        );
        expect(thirdOut.kodyRulesReusedFrom).toBe('exec-1');
    });

    it('runs the rules again when a rule finding of the failed attempt was not delivered', async () => {
        const store = makeStore();
        const { stage, reviewOrchestrator } = makeStage(store);
        reviewOrchestrator.execute.mockImplementation(rulesOkGeneralistFails);

        const first = store.startExecution('exec-1');
        await (stage as any).executeStage(makeContext(first));
        first.status = AutomationStatus.ERROR;
        deliverRuleFinding(store, 'exec-1', DeliveryStatus.FAILED);

        const second = store.startExecution('exec-2');
        const out = await (stage as any).executeStage(makeContext(second));
        expect(
            reviewOrchestrator.execute.mock.calls[1][0].kodyRules,
        ).toHaveLength(1);
        expect(out.kodyRulesReusedFrom).toBeUndefined();
    });

    it('leaves no mark when a rules shard failed', async () => {
        const store = makeStore();
        const { stage, reviewOrchestrator } = makeStage(store);
        reviewOrchestrator.execute.mockImplementation(async (input: any) => {
            const out = await rulesOkGeneralistFails(input);
            out.agentResults[0].shardsErrored = 1;
            return out;
        });

        const first = store.startExecution('exec-1');
        await (stage as any).executeStage(makeContext(first));
        expect(marksOf(store, 'exec-1')).toEqual([]);
    });

    it('runs the rules on `--force` and on a mode flag', async () => {
        const store = makeStore();
        const { stage, reviewOrchestrator } = makeStage(store);
        reviewOrchestrator.execute.mockImplementation(rulesOkGeneralistFails);

        const first = store.startExecution('exec-1');
        await (stage as any).executeStage(makeContext(first));
        first.status = AutomationStatus.ERROR;
        deliverRuleFinding(store, 'exec-1');

        const forced = store.startExecution('exec-2');
        await (stage as any).executeStage(
            makeContext(forced, { origin: 'command-force' }),
        );
        expect(
            reviewOrchestrator.execute.mock.calls[1][0].kodyRules,
        ).toHaveLength(1);
        forced.status = AutomationStatus.ERROR;
        deliverRuleFinding(store, 'exec-2');

        const heavy = store.startExecution('exec-3');
        await (stage as any).executeStage(
            makeContext(heavy, { requestedReviewMode: 'heavy' }),
        );
        expect(
            reviewOrchestrator.execute.mock.calls[2][0].kodyRules,
        ).toHaveLength(1);
    });

    it('runs the rules after a new push', async () => {
        const store = makeStore();
        const { stage, reviewOrchestrator } = makeStage(store);
        reviewOrchestrator.execute.mockImplementation(rulesOkGeneralistFails);

        const first = store.startExecution('exec-1');
        await (stage as any).executeStage(makeContext(first));
        first.status = AutomationStatus.ERROR;
        deliverRuleFinding(store, 'exec-1');

        const newHead = 'f'.repeat(40);
        const second = store.startExecution('exec-2');
        await (stage as any).executeStage(
            makeContext(second, {
                pullRequest: {
                    number: 7,
                    head: { sha: newHead },
                    base: { ref: 'main' },
                },
                prAllCommits: [{ sha: HEAD }, { sha: newHead }],
            }),
        );
        expect(
            reviewOrchestrator.execute.mock.calls[1][0].kodyRules,
        ).toHaveLength(1);
    });
});
