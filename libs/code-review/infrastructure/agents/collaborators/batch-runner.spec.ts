/**
 * #2171 — a chunked review carries what each batch says about itself. A large
 * PR is split into batches; if one batch ended without finishing, or left
 * findings unverified, the aggregate the orchestrator sees has to say so.
 */
import { runChunkedReview } from './batch-runner';
import type {
    ReviewAgentInput,
    ReviewAgentOutput,
} from '@libs/code-review/infrastructure/agents/review-agent.contract';

const bigPatch = (name: string) =>
    `@@ -1,1 +1,400 @@\n${Array.from({ length: 400 }, (_, i) => `+const ${name}${i} = ${i};`).join('\n')}`;

function makeInput(): ReviewAgentInput {
    return {
        organizationAndTeamData: { organizationId: 'org', teamId: 'team' },
        changedFiles: [
            { filename: 'src/a.ts', patch: bigPatch('a') },
            { filename: 'src/b.ts', patch: bigPatch('b') },
        ],
        prNumber: 7,
    } as unknown as ReviewAgentInput;
}

function batchResult(over: Partial<ReviewAgentOutput> = {}): ReviewAgentOutput {
    return {
        suggestions: [],
        agentName: 'agent',
        agentCategory: 'bug',
        turnsUsed: 3,
        durationMs: 1,
        hitHardLimit: false,
        finishReason: 'stop',
        ...over,
    };
}

function run(results: Array<ReviewAgentOutput | Error>) {
    const queue = [...results];
    return runChunkedReview(makeInput(), {
        identity: {
            name: 'agent',
            description: 'd',
            goal: 'g',
            expertise: [],
        },
        agentCategory: 'bug',
        startTime: Date.now(),
        // Small enough that each file lands in its own batch.
        diffBudget: 3_000,
        runBatch: async () => {
            const next = queue.shift() ?? batchResult();
            if (next instanceof Error) {
                throw next;
            }
            return next;
        },
        logger: { log: jest.fn(), error: jest.fn() },
    });
}

describe('runChunkedReview — #2171', () => {
    it('splits the fixture into two batches', async () => {
        const runBatch = jest.fn(async () => batchResult());
        await runChunkedReview(makeInput(), {
            identity: {
                name: 'agent',
                description: 'd',
                goal: 'g',
                expertise: [],
            },
            agentCategory: 'bug',
            startTime: Date.now(),
            diffBudget: 3_000,
            runBatch,
            logger: { log: jest.fn(), error: jest.fn() },
        });
        expect(runBatch).toHaveBeenCalledTimes(2);
    });

    it('hands no batch the parent’s file tiers (#2205)', async () => {
        const runBatch = jest.fn(async (_: ReviewAgentInput) => batchResult());
        await runChunkedReview(
            {
                ...makeInput(),
                fileTiers: new Map([
                    ['src/a.ts', 'critical'],
                    ['src/b.ts', 'optional'],
                ]),
            },
            {
                identity: {
                    name: 'agent',
                    description: 'd',
                    goal: 'g',
                    expertise: [],
                },
                agentCategory: 'bug',
                startTime: Date.now(),
                diffBudget: 3_000,
                runBatch,
                logger: { log: jest.fn(), error: jest.fn() },
            },
        );
        expect(runBatch).toHaveBeenCalledTimes(2);
        for (const [batchInput] of runBatch.mock.calls) {
            expect(batchInput.fileTiers).toBeUndefined();
        }
    });

    it('is incomplete when any batch ended without finishing', async () => {
        const out = await run([
            batchResult(),
            batchResult({ hitHardLimit: true, finishReason: 'truncated' }),
        ]);

        expect(out.hitHardLimit).toBe(true);
        expect(out.finishReason).toBe('truncated');
    });

    it('is complete when every batch finished', async () => {
        const out = await run([batchResult(), batchResult()]);

        expect(out.hitHardLimit).toBe(false);
        expect(out.finishReason).toBe('stop');
    });

    it('carries every batch’s unverified findings', async () => {
        const out = await run([
            batchResult({
                discardedByVerifyError: [{ relevantFile: 'src/a.ts' }],
            }),
            batchResult({
                discardedByVerifyError: [{ relevantFile: 'src/b.ts' }],
            }),
        ]);

        expect(
            (out.discardedByVerifyError ?? []).map((s) => s.relevantFile),
        ).toEqual(['src/a.ts', 'src/b.ts']);
    });

    it('is incomplete when one batch threw and another finished', async () => {
        const out = await run([
            batchResult(),
            new Error('provider rate limit'),
        ]);

        expect(out.hitHardLimit).toBe(true);
        expect(out.finishReason).toBe('no-result');
    });

    it('keeps the findings of the batches that finished', async () => {
        const out = await run([
            batchResult({ suggestions: [{ relevantFile: 'src/a.ts' }] }),
            new Error('timeout'),
        ]);

        expect(out.suggestions.map((s) => s.relevantFile)).toEqual([
            'src/a.ts',
        ]);
        expect(out.hitHardLimit).toBe(true);
    });

    it('still throws when every batch failed and nothing was found', async () => {
        await expect(
            run([new Error('first'), new Error('second')]),
        ).rejects.toThrow('first');
    });

    it('does not override a batch that was already cut short', async () => {
        const out = await run([
            batchResult({ hitHardLimit: true, finishReason: 'truncated' }),
            new Error('timeout'),
        ]);

        expect(out.finishReason).toBe('truncated');
    });
});

describe('runChunkedReview — heavy mode lenses (#2578)', () => {
    it('counts only the agent’s own findings, per batch and in total', async () => {
        const events: Array<{ status: string; findings?: number }> = [];
        const queue = [
            batchResult({
                suggestions: [{}, {}, {}],
                specialistFindings: 2,
            }),
            batchResult({ suggestions: [{}, {}], specialistFindings: 1 }),
        ];
        const out = await runChunkedReview(
            {
                ...makeInput(),
                onAgentProgress: (e) =>
                    events.push({ status: e.status, findings: e.findings }),
            },
            {
                identity: {
                    name: 'agent',
                    description: 'd',
                    goal: 'g',
                    expertise: [],
                },
                agentCategory: 'bug',
                startTime: Date.now(),
                diffBudget: 3_000,
                runBatch: async () => queue.shift() ?? batchResult(),
                logger: { log: jest.fn(), error: jest.fn() },
            },
        );

        expect(
            events
                .filter((e) => e.status === 'batch_completed')
                .map((e) => e.findings),
        ).toEqual([1, 1]);
        expect(events[events.length - 1]).toEqual({
            status: 'completed',
            findings: 2,
        });
        expect(out.suggestions).toHaveLength(5);
        expect(out.specialistFindings).toBe(3);
    });
});

describe('runChunkedReview — #2767', () => {
    it('tells every batch which files the other batches hold', async () => {
        const runBatch = jest.fn(async (_: ReviewAgentInput) => batchResult());
        await runChunkedReview(makeInput(), {
            identity: {
                name: 'agent',
                description: 'd',
                goal: 'g',
                expertise: [],
            },
            agentCategory: 'bug',
            startTime: Date.now(),
            diffBudget: 3_000,
            runBatch,
            logger: { log: jest.fn(), error: jest.fn() },
        });

        expect(runBatch).toHaveBeenCalledTimes(2);
        for (const [batchInput] of runBatch.mock.calls) {
            expect(batchInput.changedFiles).toHaveLength(1);
            expect(batchInput.allBatchFiles?.map((f) => f.filename)).toEqual([
                'src/a.ts',
                'src/b.ts',
            ]);
        }
    });

    it('keeps the outer file list when a batch splits again', async () => {
        const runBatch = jest.fn(async (_: ReviewAgentInput) => batchResult());
        const allBatchFiles = [
            ...makeInput().changedFiles,
            { filename: 'src/c.ts', patch: bigPatch('c') },
        ];
        await runChunkedReview(
            { ...makeInput(), allBatchFiles },
            {
                identity: {
                    name: 'agent',
                    description: 'd',
                    goal: 'g',
                    expertise: [],
                },
                agentCategory: 'bug',
                startTime: Date.now(),
                diffBudget: 3_000,
                runBatch,
                logger: { log: jest.fn(), error: jest.fn() },
            },
        );

        expect(runBatch).toHaveBeenCalledTimes(2);
        for (const [batchInput] of runBatch.mock.calls) {
            expect(batchInput.allBatchFiles).toEqual(allBatchFiles);
        }
    });
});

describe('runChunkedReview — failed lenses across batches (#2364)', () => {
    const lens = (id: string) => `lens-${id}`;

    it('unions failed and ran, so a lens that failed in one batch and ran in another is in both', async () => {
        const out = await run([
            batchResult({
                heavyLenses: {
                    modelName: 'm',
                    failed: [lens('a'), lens('b')],
                    ran: [lens('c')],
                },
            }),
            batchResult({
                heavyLenses: {
                    modelName: 'm',
                    failed: [],
                    ran: [lens('a'), lens('c')],
                },
            }),
        ]);

        expect(out.heavyLenses).toEqual({
            modelName: 'm',
            failed: [lens('a'), lens('b')],
            ran: [lens('c'), lens('a')],
        });
    });

    it('leaves heavyLenses out when no batch ran a lens', async () => {
        const out = await run([batchResult(), batchResult()]);
        expect(out.heavyLenses).toBeUndefined();
    });
});
