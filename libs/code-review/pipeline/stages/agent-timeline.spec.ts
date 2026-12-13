import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import { AgentProgressReporter } from '@libs/code-review/infrastructure/agents/collaborators/agent-progress-reporter';
import type { AgentProgressEvent } from '@libs/code-review/infrastructure/agents/review-agent.contract';
import { LLM } from '@libs/llm/llm';
import { frozenContext } from '../../../../test/fixtures/frozen-pipeline-context';
import { CodeReviewPipelineContext } from '../context/code-review-pipeline.context';
import { AgentReviewStage } from './agent-review.stage';
import {
    AgentTimelineTracker,
    customAgentSlugOf,
    formatAgentLabel,
    getAgentStageName,
    type AgentTimelineRowWriter,
} from './agent-timeline';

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

const TERMINAL_STATUSES = new Set<AutomationStatus>([
    AutomationStatus.SUCCESS,
    AutomationStatus.ERROR,
    AutomationStatus.PARTIAL_ERROR,
    AutomationStatus.SKIPPED,
]);

interface SimulatedRow {
    id: string;
    stageName: string;
    status: AutomationStatus;
    message: string;
    metadata: Record<string, unknown>;
    finishedAt?: Date;
    history: AutomationStatus[];
}

/** Deterministic PRNG (Mulberry32) so randomized interleavings are 100% reproducible. */
function mulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function shuffle<T>(items: readonly T[], rng: () => number): T[] {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
}

function createSimulatedWriter(opts?: {
    rng?: () => number;
    maxDelayTicks?: number;
    returnUndefinedId?: boolean;
}) {
    const rows: SimulatedRow[] = [];
    const rowsById = new Map<string, SimulatedRow>();
    const regressions: Array<{
        rowId: string;
        stageName: string;
        from: AutomationStatus;
        to: AutomationStatus;
    }> = [];
    let nextId = 1;

    const maybeDelay = async () => {
        const maxTicks = opts?.maxDelayTicks ?? 0;
        if (!opts?.rng || maxTicks <= 0) return;
        const ticks = Math.floor(opts.rng() * (maxTicks + 1));
        for (let i = 0; i < ticks; i++) {
            await Promise.resolve();
        }
    };

    const writer: AgentTimelineRowWriter = {
        create: async (stageName, data) => {
            await maybeDelay();
            if (opts?.returnUndefinedId) {
                return undefined;
            }
            const id = `row-${nextId++}`;
            const row: SimulatedRow = {
                id,
                stageName,
                status: data.status,
                message: data.message,
                metadata: { ...data.metadata },
                finishedAt: data.finishedAt,
                history: [data.status],
            };
            rows.push(row);
            rowsById.set(id, row);
            return id;
        },
        update: async (uuid, data) => {
            await maybeDelay();
            const row = rowsById.get(uuid);
            if (!row) {
                throw new Error(`Unknown row ${uuid}`);
            }
            if (
                TERMINAL_STATUSES.has(row.status) &&
                data.status === AutomationStatus.IN_PROGRESS
            ) {
                regressions.push({
                    rowId: uuid,
                    stageName: row.stageName,
                    from: row.status,
                    to: data.status,
                });
            }
            row.status = data.status;
            row.message = data.message;
            row.metadata = { ...row.metadata, ...data.metadata };
            if (data.finishedAt) {
                row.finishedAt = data.finishedAt;
            }
            row.history.push(data.status);
        },
    };

    return { writer, rows, regressions };
}

describe('AgentProgressReporter batch identity forwarding', () => {
    it('preserves batchIndex and batchTotal on every sent event without clobbering', () => {
        const emitted: AgentProgressEvent[] = [];
        const reporter = new AgentProgressReporter((e) => emitted.push(e), {
            agentName: 'kodus-generalist-review-agent',
            agentCategory: 'generalist',
            batchIndex: 2,
            batchTotal: 3,
        });

        reporter.send({ status: 'started' });
        reporter.send({
            status: 'investigating',
            step: 5,
            batchIndex: undefined,
            batchTotal: undefined,
        });
        reporter.send({ status: 'completed', findings: 2, durationMs: 4000 });

        expect(emitted).toHaveLength(3);
        for (const e of emitted) {
            expect(e.batchIndex).toBe(2);
            expect(e.batchTotal).toBe(3);
        }
    });
});

describe('AgentTimeline key and label normalization', () => {
    it('strips trailing batch X/Y from customAgentSlugOf and keys built-in and custom batches uniformly', () => {
        const customBatchStart: AgentProgressEvent = {
            agentName: 'kodus-custom-agent-test-quality',
            agentCategory: 'custom_agent',
            status: 'batch_started',
            batchIndex: 1,
            batchTotal: 2,
            batchFiles: 4,
        };
        const customRecursiveStart: AgentProgressEvent = {
            agentName: 'kodus-custom-agent-test-quality batch 1/2',
            agentCategory: 'custom_agent',
            status: 'started',
            batchIndex: 1,
            batchTotal: 2,
        };
        const customAggregate: AgentProgressEvent = {
            agentName: 'kodus-custom-agent-test-quality',
            agentCategory: 'custom_agent',
            status: 'completed',
            findings: 3,
        };
        const builtinBatch: AgentProgressEvent = {
            agentName: 'kodus-generalist-review-agent',
            agentCategory: 'generalist',
            status: 'investigating',
            step: 3,
            batchIndex: 2,
            batchTotal: 3,
        };
        const builtinAggregate: AgentProgressEvent = {
            agentName: 'kodus-generalist-review-agent',
            agentCategory: 'generalist',
            status: 'completed',
            findings: 1,
        };

        expect(customAgentSlugOf(customRecursiveStart)).toBe('test-quality');
        expect(getAgentStageName(customBatchStart)).toBe(
            'AgentReview::custom-agent-test-quality batch 1/2',
        );
        expect(getAgentStageName(customRecursiveStart)).toBe(
            'AgentReview::custom-agent-test-quality batch 1/2',
        );
        expect(getAgentStageName(customAggregate)).toBe(
            'AgentReview::custom-agent-test-quality',
        );
        expect(getAgentStageName(builtinBatch)).toBe(
            'AgentReview::generalist batch 2/3',
        );
        expect(getAgentStageName(builtinAggregate)).toBe(
            'AgentReview::generalist',
        );

        const names = new Map([['test-quality', 'Test Quality']]);
        expect(formatAgentLabel(customRecursiveStart, names)).toBe(
            'Test Quality — batch 1/2 — investigating...',
        );
    });
});

describe('AgentTimelineTracker', () => {
    it('maps batch_completed to SUCCESS with finishedAt and prevents duplicate rows across batch_started + started', async () => {
        const { writer, rows, regressions } = createSimulatedWriter();
        const tracker = new AgentTimelineTracker(writer);

        void tracker.record({
            agentName: 'kodus-generalist-review-agent',
            agentCategory: 'generalist',
            status: 'batch_started',
            batchIndex: 1,
            batchTotal: 2,
            batchFiles: 5,
        });
        void tracker.record({
            agentName: 'kodus-generalist-review-agent',
            agentCategory: 'generalist',
            status: 'started',
            batchIndex: 1,
            batchTotal: 2,
        });
        void tracker.record({
            agentName: 'kodus-generalist-review-agent',
            agentCategory: 'generalist',
            status: 'investigating',
            batchIndex: 1,
            batchTotal: 2,
            step: 5,
            toolCalls: [{ tool: 'readFile', args: 'a.ts' }],
        });
        void tracker.record({
            agentName: 'kodus-generalist-review-agent',
            agentCategory: 'generalist',
            status: 'batch_completed',
            batchIndex: 1,
            batchTotal: 2,
            findings: 2,
            durationMs: 12000,
        });
        await tracker.flush();

        expect(rows).toHaveLength(1);
        expect(rows[0].stageName).toBe('AgentReview::generalist batch 1/2');
        expect(rows[0].status).toBe(AutomationStatus.SUCCESS);
        expect(rows[0].finishedAt).toBeInstanceOf(Date);
        expect(regressions).toEqual([]);
    });

    it('never regresses a completed row back to IN_PROGRESS on late batch_completed or investigating events', async () => {
        const { writer, rows, regressions } = createSimulatedWriter();
        const tracker = new AgentTimelineTracker(writer);

        void tracker.record({
            agentName: 'kodus-generalist-review-agent',
            agentCategory: 'generalist',
            status: 'started',
            batchIndex: 1,
            batchTotal: 2,
        });
        void tracker.record({
            agentName: 'kodus-generalist-review-agent',
            agentCategory: 'generalist',
            status: 'completed',
            batchIndex: 1,
            batchTotal: 2,
            findings: 1,
            step: 4,
            durationMs: 5000,
        });
        void tracker.record({
            agentName: 'kodus-generalist-review-agent',
            agentCategory: 'generalist',
            status: 'investigating',
            batchIndex: 1,
            batchTotal: 2,
            step: 3,
        });
        void tracker.record({
            agentName: 'kodus-generalist-review-agent',
            agentCategory: 'generalist',
            status: 'batch_completed',
            batchIndex: 1,
            batchTotal: 2,
            findings: 1,
            durationMs: 5100,
        });
        await tracker.flush();

        expect(rows).toHaveLength(1);
        expect(rows[0].status).toBe(AutomationStatus.SUCCESS);
        expect(rows[0].finishedAt).toBeInstanceOf(Date);
        expect(rows[0].metadata.agentTrace).toEqual(
            expect.objectContaining({ steps: 4, findings: 1 }),
        );
        expect(regressions).toEqual([]);
    });

    it('preserves ERROR when hitHardLimit error precedes batch_completed', async () => {
        const { writer, rows } = createSimulatedWriter();
        const tracker = new AgentTimelineTracker(writer);

        void tracker.record({
            agentName: 'kodus-generalist-review-agent',
            agentCategory: 'generalist',
            status: 'started',
            batchIndex: 1,
            batchTotal: 2,
        });
        void tracker.record({
            agentName: 'kodus-generalist-review-agent',
            agentCategory: 'generalist',
            status: 'error',
            batchIndex: 1,
            batchTotal: 2,
            finishReason: 'max-steps',
            step: 25,
        });
        void tracker.record({
            agentName: 'kodus-generalist-review-agent',
            agentCategory: 'generalist',
            status: 'batch_completed',
            batchIndex: 1,
            batchTotal: 2,
            findings: 0,
        });
        await tracker.flush();

        expect(rows).toHaveLength(1);
        expect(rows[0].status).toBe(AutomationStatus.ERROR);
        expect(rows[0].finishedAt).toBeInstanceOf(Date);
    });

    it('creates terminal row directly with finishedAt when completed arrives without started', async () => {
        const { writer, rows, regressions } = createSimulatedWriter();
        const tracker = new AgentTimelineTracker(writer);

        void tracker.record({
            agentName: 'kodus-generalist-review-agent',
            agentCategory: 'generalist',
            status: 'completed',
            findings: 3,
            durationMs: 9000,
        });
        void tracker.record({
            agentName: 'kodus-generalist-review-agent',
            agentCategory: 'generalist',
            status: 'started',
        });
        await tracker.flush();

        expect(rows).toHaveLength(1);
        expect(rows[0].status).toBe(AutomationStatus.SUCCESS);
        expect(rows[0].finishedAt).toBeInstanceOf(Date);
        expect(regressions).toEqual([]);
    });

    it('closePending finalizes only tracked non-terminal rows with a rowId and drops late events', async () => {
        const { writer, rows, regressions } = createSimulatedWriter();
        const tracker = new AgentTimelineTracker(writer);

        void tracker.record({
            agentName: 'kodus-generalist-review-agent',
            agentCategory: 'generalist',
            status: 'started',
            batchIndex: 1,
            batchTotal: 2,
        });
        void tracker.record({
            agentName: 'kodus-generalist-review-agent',
            agentCategory: 'generalist',
            status: 'completed',
            batchIndex: 1,
            batchTotal: 2,
            findings: 1,
        });
        void tracker.record({
            agentName: 'kodus-generalist-review-agent',
            agentCategory: 'generalist',
            status: 'started',
            batchIndex: 2,
            batchTotal: 2,
        });

        await tracker.closePending(
            AutomationStatus.ERROR,
            'Agent review failed before completing',
        );
        // Straggler after close must be dropped
        void tracker.record({
            agentName: 'kodus-generalist-review-agent',
            agentCategory: 'generalist',
            status: 'started',
            batchIndex: 3,
            batchTotal: 3,
        });
        void tracker.record({
            agentName: 'kodus-generalist-review-agent',
            agentCategory: 'generalist',
            status: 'investigating',
            batchIndex: 2,
            batchTotal: 2,
            step: 9,
        });
        await tracker.flush();

        expect(rows).toHaveLength(2);
        expect(rows[0].status).toBe(AutomationStatus.SUCCESS);
        expect(rows[1].status).toBe(AutomationStatus.ERROR);
        expect(rows[1].finishedAt).toBeInstanceOf(Date);
        expect(regressions).toEqual([]);
    });

    it('closePending does not call create or update when rowId is undefined', async () => {
        const create = jest.fn().mockResolvedValue(undefined);
        const update = jest.fn().mockResolvedValue(undefined);
        const tracker = new AgentTimelineTracker({ create, update });

        void tracker.record({
            agentName: 'kodus-generalist-review-agent',
            agentCategory: 'generalist',
            status: 'started',
        });
        await tracker.closePending(AutomationStatus.ERROR, 'aborted');
        await tracker.flush();

        expect(create).toHaveBeenCalledTimes(1);
        expect(update).not.toHaveBeenCalled();
    });

    it('fuzzes 1,200 deterministic randomized async event orderings with zero stuck rows, duplicates, or regressions', async () => {
        const ITERATIONS = 1200;
        const rng = mulberry32(0x20261207);

        for (let iter = 0; iter < ITERATIONS; iter++) {
            const { writer, rows, regressions } = createSimulatedWriter({
                rng,
                maxDelayTicks: 3,
            });
            const tracker = new AgentTimelineTracker(writer, {
                customAgentNames: new Map([['test-quality', 'Test Quality']]),
            });

            const events: AgentProgressEvent[] = [];
            const isMultiBatch = rng() < 0.7;
            const useReplica = rng() < 0.35;
            const useCustom = rng() < 0.5;
            const agentName = useCustom
                ? 'kodus-custom-agent-test-quality'
                : 'kodus-generalist-review-agent';
            const agentCategory = useCustom ? 'custom_agent' : 'generalist';
            const replicaProps = useReplica
                ? {
                      agentReplicaIndex: rng() < 0.5 ? 1 : 2,
                      agentReplicaTotal: 2,
                  }
                : {};

            if (isMultiBatch) {
                const batchTotal = rng() < 0.5 ? 2 : 3;
                for (let b = 1; b <= batchTotal; b++) {
                    const batchAgentName =
                        useCustom && rng() < 0.6
                            ? `${agentName} batch ${b}/${batchTotal}`
                            : agentName;
                    events.push(
                        {
                            agentName,
                            agentCategory,
                            ...replicaProps,
                            status: 'batch_started',
                            batchIndex: b,
                            batchTotal,
                            batchFiles: 3,
                        },
                        {
                            agentName: batchAgentName,
                            agentCategory,
                            ...replicaProps,
                            status: 'started',
                            batchIndex: b,
                            batchTotal,
                        },
                        {
                            agentName: batchAgentName,
                            agentCategory,
                            ...replicaProps,
                            status: 'investigating',
                            batchIndex: b,
                            batchTotal,
                            step: 5,
                            toolCalls: [{ tool: 'readFile', args: `f${b}.ts` }],
                        },
                    );
                    const outcomeRoll = rng();
                    if (outcomeRoll < 0.5) {
                        events.push(
                            {
                                agentName: batchAgentName,
                                agentCategory,
                                ...replicaProps,
                                status: 'completed',
                                batchIndex: b,
                                batchTotal,
                                findings: 1,
                                durationMs: 1000,
                            },
                            {
                                agentName,
                                agentCategory,
                                ...replicaProps,
                                status: 'batch_completed',
                                batchIndex: b,
                                batchTotal,
                                findings: 1,
                                durationMs: 1100,
                            },
                        );
                    } else if (outcomeRoll < 0.8) {
                        events.push({
                            agentName: batchAgentName,
                            agentCategory,
                            ...replicaProps,
                            status: 'error',
                            batchIndex: b,
                            batchTotal,
                            errorMessage: 'timeout',
                        });
                    }
                    // Remaining 20%: batch crashes before emitting a terminal event;
                    // closePending must reconcile it.
                }
                if (rng() < 0.8) {
                    events.push({
                        agentName,
                        agentCategory,
                        ...replicaProps,
                        status: rng() < 0.85 ? 'completed' : 'error',
                        findings: 2,
                        durationMs: 3000,
                    });
                }
            } else {
                events.push(
                    {
                        agentName,
                        agentCategory,
                        ...replicaProps,
                        status: 'started',
                    },
                    {
                        agentName,
                        agentCategory,
                        ...replicaProps,
                        status: 'investigating',
                        step: 2,
                        toolCalls: [{ tool: 'grep', args: 'foo' }],
                    },
                );
                const roll = rng();
                if (roll < 0.45) {
                    events.push({
                        agentName,
                        agentCategory,
                        ...replicaProps,
                        status: 'completed',
                        findings: 0,
                        durationMs: 500,
                    });
                } else if (roll < 0.8) {
                    events.push({
                        agentName,
                        agentCategory,
                        ...replicaProps,
                        status: 'error',
                        errorMessage: 'failed',
                    });
                }
            }

            const shuffled = shuffle(events, rng);
            for (const ev of shuffled) {
                void tracker.record(ev);
            }

            const closeStatus =
                rng() < 0.5 ? AutomationStatus.ERROR : AutomationStatus.SKIPPED;
            await tracker.closePending(closeStatus, 'stage finalized');

            // Emit late stragglers after closePending
            const lateEvents: AgentProgressEvent[] = [
                {
                    agentName,
                    agentCategory,
                    ...replicaProps,
                    status: 'investigating',
                    step: 99,
                    ...(isMultiBatch ? { batchIndex: 1, batchTotal: 2 } : {}),
                },
                {
                    agentName,
                    agentCategory,
                    ...replicaProps,
                    status: 'started',
                    ...(isMultiBatch ? { batchIndex: 2, batchTotal: 2 } : {}),
                },
                {
                    agentName,
                    agentCategory,
                    ...replicaProps,
                    status: 'batch_completed',
                    ...(isMultiBatch ? { batchIndex: 1, batchTotal: 2 } : {}),
                },
            ];
            for (const late of lateEvents) {
                void tracker.record(late);
            }
            await tracker.flush();

            // Invariant 1: 0 regressions from terminal back to IN_PROGRESS
            expect(regressions).toEqual([]);

            // Invariant 2: 0 duplicate rows for any stageName key
            const seenKeys = new Set<string>();
            for (const row of rows) {
                expect(seenKeys.has(row.stageName)).toBe(false);
                seenKeys.add(row.stageName);

                // Invariant 3: 0 stuck IN_PROGRESS rows after completion/close
                expect(TERMINAL_STATUSES.has(row.status)).toBe(true);
                expect(row.finishedAt).toBeInstanceOf(Date);
            }
        }
    });
});

describe('AgentReviewStage — flushes and closes timeline before stage exit', () => {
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

    const makeStage = (automationExecutionService: any) => {
        const reviewOrchestrator = { execute: jest.fn() };
        const stage = new AgentReviewStage(
            automationExecutionService,
            { findByExternalId: jest.fn().mockResolvedValue(null) } as any,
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
        );
        return { stage, reviewOrchestrator };
    };

    const makeContext = () =>
        frozenContext({
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            repository: { id: 'repo-1', name: 'repo-1' },
            pullRequest: { number: 7 },
            platformType: 'GITHUB',
            changedFiles: [{ filename: 'src/user.ts' }],
            codeReviewConfig: {
                reviewOptions: {},
                resolvedModelSlot: { provider: 'openai', model: 'gpt-4o-mini' },
            },
            pipelineMetadata: {
                lastExecution: { uuid: '11111111-2222-3333-4444-555555555555' },
            },
            validSuggestions: [],
            discardedSuggestions: [],
            errors: [],
        }) as any as CodeReviewPipelineContext;

    it('closes lingering IN_PROGRESS rows and flushes before executeStage returns on orchestrator failure', async () => {
        const rows = new Map<
            string,
            { stageName: string; status: AutomationStatus; finishedAt?: Date }
        >();
        let seq = 1;
        const automationExecutionService = {
            findLatestStageLog: jest.fn(),
            updateCodeReview: jest.fn(
                async (_filter, exec, _msg, stageName) => {
                    await new Promise((r) => setTimeout(r, 10));
                    const uuid = `log-${seq++}`;
                    rows.set(uuid, { stageName, status: exec.status });
                    return { stageLog: { uuid } };
                },
            ),
            updateStageLog: jest.fn(async (uuid, data) => {
                const row = rows.get(uuid);
                if (row) {
                    row.status = data.status;
                    row.finishedAt = data.finishedAt;
                }
            }),
        } as any;

        const { stage, reviewOrchestrator } = makeStage(
            automationExecutionService,
        );
        reviewOrchestrator.execute.mockImplementation(async (input: any) => {
            input.onAgentProgress?.({
                agentName: 'kodus-generalist-review-agent',
                agentCategory: 'generalist',
                status: 'batch_started',
                batchIndex: 1,
                batchTotal: 2,
                batchFiles: 4,
            });
            throw new Error('provider crashed');
        });

        await (stage as any).executeStage(makeContext());

        // Immediately after executeStage settles (no setImmediate), all rows must be flushed and closed.
        expect(rows.size).toBe(1);
        const [onlyRow] = [...rows.values()];
        expect(onlyRow.stageName).toBe('AgentReview::generalist batch 1/2');
        expect(onlyRow.status).toBe(AutomationStatus.ERROR);
        expect(onlyRow.finishedAt).toBeInstanceOf(Date);
    });

    it('keeps row non-terminal when writer.update returns false so closePending can retry', async () => {
        let shouldFail = true;
        const updates: Array<{ uuid: string; status: AutomationStatus }> = [];
        const tracker = new AgentTimelineTracker({
            create: jest.fn().mockResolvedValue('row-1'),
            update: jest.fn(async (uuid, data) => {
                updates.push({ uuid, status: data.status });
                if (shouldFail) {
                    shouldFail = false;
                    return false;
                }
                return true;
            }),
        });

        await tracker.record({
            agentName: 'kodus-generalist-review-agent',
            agentCategory: 'generalist',
            status: 'started',
        });
        await tracker.record({
            agentName: 'kodus-generalist-review-agent',
            agentCategory: 'generalist',
            status: 'completed',
            findings: 1,
        });
        await tracker.closePending(AutomationStatus.ERROR, 'stage exit');
        await tracker.flush();

        expect(updates).toEqual([
            { uuid: 'row-1', status: AutomationStatus.SUCCESS },
            { uuid: 'row-1', status: AutomationStatus.SUCCESS },
        ]);
    });

    it('calls pass.onLoopEnd before awaiting slow timeline flush', async () => {
        const order: string[] = [];
        const automationExecutionService = {
            findLatestStageLog: jest.fn(),
            updateCodeReview: jest.fn(async () => {
                await new Promise((r) => setTimeout(r, 40));
                order.push('trace_write_done');
                return { stageLog: { uuid: 'log-1' } };
            }),
            updateStageLog: jest.fn(async () => {
                order.push('trace_update_done');
            }),
        } as any;

        const { stage, reviewOrchestrator } = makeStage(
            automationExecutionService,
        );
        reviewOrchestrator.execute.mockImplementation(async (input: any) => {
            input.onAgentProgress?.({
                agentName: 'kodus-generalist-review-agent',
                agentCategory: 'generalist',
                status: 'started',
            });
            return {
                suggestions: [],
                agentResults: [],
                failures: [],
                incomplete: [],
                warnings: [],
            };
        });

        await (stage as any).reviewPass(makeContext(), {
            scope: 'native',
            onLoopEnd: () => {
                order.push('onLoopEnd');
            },
        });

        expect(order[0]).toBe('onLoopEnd');
    });

    it('stops accepting late trace events after pass.abandoned fires', async () => {
        const automationExecutionService = {
            findLatestStageLog: jest.fn(),
            updateCodeReview: jest
                .fn()
                .mockResolvedValue({ stageLog: { uuid: 'log-1' } }),
            updateStageLog: jest.fn().mockResolvedValue(undefined),
        } as any;
        const { stage } = makeStage(automationExecutionService);
        const controller = new AbortController();

        const trace = (stage as any).createAgentProgressCallback(
            '11111111-2222-3333-4444-555555555555',
            7,
            'repo-1',
            undefined,
            { key: 'm1', label: 'Model 1' },
            controller.signal,
        );

        controller.abort();
        trace.onAgentProgress({
            agentName: 'kodus-generalist-review-agent',
            agentCategory: 'generalist',
            status: 'completed',
            findings: 0,
        });
        await trace.flush();
        trace.dispose();

        expect(
            automationExecutionService.updateCodeReview,
        ).not.toHaveBeenCalled();
    });

    it('propagates false from real AutomationExecutionService.updateStageLog so closePending retries closing a row after a transient updateById failure (#46)', async () => {
        const { AutomationExecutionService } = await import(
            '@libs/automation/infrastructure/adapters/services/automationExecution.service'
        );
        let failFirstUpdate = true;
        const updateById = jest.fn(async (uuid: string, data: any) => {
            if (failFirstUpdate) {
                failFirstUpdate = false;
                throw new Error('transient connection reset');
            }
            return { uuid, ...data };
        });
        const automationExecutionService = new AutomationExecutionService(
            {
                update: jest.fn().mockResolvedValue({
                    uuid: '11111111-2222-3333-4444-555555555555',
                    status: AutomationStatus.IN_PROGRESS,
                }),
            } as any,
            {
                create: jest.fn().mockResolvedValue({
                    uuid: 'log-retry-1',
                    status: AutomationStatus.IN_PROGRESS,
                }),
                updateById,
            } as any,
            { emit: jest.fn() } as any,
        );

        const { stage, reviewOrchestrator } = makeStage(
            automationExecutionService,
        );
        reviewOrchestrator.execute.mockImplementation(async (input: any) => {
            input.onAgentProgress?.({
                agentName: 'kodus-generalist-review-agent',
                agentCategory: 'generalist',
                status: 'started',
            });
            input.onAgentProgress?.({
                agentName: 'kodus-generalist-review-agent',
                agentCategory: 'generalist',
                status: 'completed',
                findings: 1,
                durationMs: 1000,
            });
            return {
                suggestions: [],
                agentResults: [],
                failures: [],
                incomplete: [],
                warnings: [],
            };
        });

        await (stage as any).executeStage(makeContext());

        // First call was the transient failure on 'completed'; second call is closePending retrying.
        expect(updateById).toHaveBeenCalledTimes(2);
        expect(updateById).toHaveBeenNthCalledWith(
            1,
            'log-retry-1',
            expect.objectContaining({ status: AutomationStatus.SUCCESS }),
        );
        expect(updateById).toHaveBeenNthCalledWith(
            2,
            'log-retry-1',
            expect.objectContaining({
                status: AutomationStatus.SUCCESS,
                finishedAt: expect.any(Date),
            }),
        );
    });

    it('keeps aggregate row non-terminal for closePending retry when first event is completed and terminal updateStageLog fails (#46)', async () => {
        const { AutomationExecutionService } = await import(
            '@libs/automation/infrastructure/adapters/services/automationExecution.service'
        );
        let failFirstUpdate = true;
        const updateById = jest.fn(async (uuid: string, data: any) => {
            if (failFirstUpdate) {
                failFirstUpdate = false;
                return null;
            }
            return { uuid, ...data };
        });
        const automationExecutionService = new AutomationExecutionService(
            {
                update: jest.fn().mockResolvedValue({
                    uuid: '11111111-2222-3333-4444-555555555555',
                    status: AutomationStatus.IN_PROGRESS,
                }),
            } as any,
            {
                create: jest.fn().mockResolvedValue({
                    uuid: 'log-agg-1',
                    status: AutomationStatus.IN_PROGRESS,
                }),
                updateById,
            } as any,
            { emit: jest.fn() } as any,
        );

        const { stage, reviewOrchestrator } = makeStage(
            automationExecutionService,
        );
        reviewOrchestrator.execute.mockImplementation(async (input: any) => {
            // Chunk runner emits 'completed' directly for the aggregate row without a prior 'started'.
            input.onAgentProgress?.({
                agentName: 'kodus-generalist-review-agent',
                agentCategory: 'generalist',
                status: 'completed',
                findings: 2,
                durationMs: 2500,
            });
            return {
                suggestions: [],
                agentResults: [],
                failures: [],
                incomplete: [],
                warnings: [],
            };
        });

        await (stage as any).executeStage(makeContext());

        expect(updateById).toHaveBeenCalledTimes(2);
        expect(updateById).toHaveBeenNthCalledWith(
            1,
            'log-agg-1',
            expect.objectContaining({ status: AutomationStatus.SUCCESS }),
        );
        expect(updateById).toHaveBeenNthCalledWith(
            2,
            'log-agg-1',
            expect.objectContaining({
                status: AutomationStatus.SUCCESS,
                finishedAt: expect.any(Date),
            }),
        );
    });
});
