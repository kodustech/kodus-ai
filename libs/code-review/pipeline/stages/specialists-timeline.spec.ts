import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import { CodeReviewExecutionService } from '@libs/automation/infrastructure/adapters/services/codeReviewExecution.service';
import type {
    AgentProgressEvent,
    SpecialistAgentEntry,
} from '@libs/code-review/infrastructure/agents/review-agent.contract';

import {
    SpecialistsTimeline,
    summarizeSpecialists,
    type SpecialistsRowWriter,
} from './specialists-timeline';

const done = (
    label: string,
    status: SpecialistAgentEntry['status'],
    kept = 0,
    batchIndex?: number,
): SpecialistAgentEntry => ({
    label,
    status,
    kept,
    ...(batchIndex && { batchIndex }),
});

const event = (
    status: AgentProgressEvent['status'],
    extra: Partial<AgentProgressEvent> = {},
): AgentProgressEvent => ({
    agentName: 'kodus-generalist-review-agent',
    agentCategory: 'specialists',
    status,
    ...extra,
});

function fakeWriter(createDelayMs = 0) {
    const calls: Array<{
        op: string;
        id?: string;
        status?: string;
        label: string;
    }> = [];
    const writer: SpecialistsRowWriter = {
        create: async (label) => {
            await new Promise((r) => setTimeout(r, createDelayMs));
            calls.push({ op: 'create', label });
            return 'row-1';
        },
        update: async (id, data) => {
            calls.push({
                op: 'update',
                id,
                status: data.status,
                label: data.message,
            });
        },
    };
    return { writer, calls };
}

describe('summarizeSpecialists', () => {
    it('counts each lens that ran and the findings the lenses kept', () => {
        const row = summarizeSpecialists([
            done('lens-a', 'success', 1),
            done('lens-b', 'success', 2),
        ]);
        expect(row.status).toBe(AutomationStatus.SUCCESS);
        expect(row.label).toBe('Specialist Agents — 2 ran · 3 findings');
    });

    it('is a partial error when some lenses failed and an error when none ran', () => {
        expect(
            summarizeSpecialists([
                done('lens-a', 'success', 1),
                done('lens-b', 'failed'),
            ]),
        ).toMatchObject({
            status: AutomationStatus.PARTIAL_ERROR,
            label: 'Specialist Agents — 1 of 2 ran · 1 finding',
        });
        expect(
            summarizeSpecialists([
                done('lens-a', 'no-result'),
                done('lens-b', 'failed'),
            ]).status,
        ).toBe(AutomationStatus.ERROR);
    });

    it('is skipped, not failed, when the generalist stopped the lenses', () => {
        const row = summarizeSpecialists(
            [done('lens-a', 'running')],
            new Set([1]),
        );
        expect(row.status).toBe(AutomationStatus.SKIPPED);
        expect(row.label).toBe(
            'Specialist Agents — stopped because the Generalist Agent failed',
        );
        expect(row.specialists).toEqual([
            expect.objectContaining({ label: 'lens-a', status: 'stopped' }),
        ]);
    });

    it("lists a stopped batch's lenses without counting them", () => {
        const row = summarizeSpecialists(
            [done('lens-a', 'running', 0, 1), done('lens-a', 'success', 2, 2)],
            new Set([1]),
        );
        expect(row.label).toBe(
            'Specialist Agents — 1 ran · 2 findings · 1 batch stopped because the Generalist Agent failed',
        );
        expect(row.specialists.map((e) => e.status)).toEqual([
            'stopped',
            'success',
        ]);
        expect(row.status).toBe(AutomationStatus.PARTIAL_ERROR);
    });

    it('never reads an entry with no lens as a success', () => {
        expect(summarizeSpecialists([]).status).toBe(AutomationStatus.SKIPPED);
    });

    it('counts a lens of a chunked review as ran only when every batch of it ran', () => {
        const row = summarizeSpecialists([
            done('lens-a', 'success', 1, 1),
            done('lens-a', 'failed', 0, 2),
            done('lens-b', 'success', 0, 1),
            done('lens-b', 'success', 1, 2),
        ]);
        expect(row.label).toBe('Specialist Agents — 1 of 2 ran · 2 findings');
    });
});

describe('SpecialistsTimeline', () => {
    it('writes the row twice: in progress when the lenses start, final at the end', async () => {
        const { writer, calls } = fakeWriter();
        const t = new SpecialistsTimeline(writer);

        await t.record(
            event('started', {
                specialists: [
                    done('lens-a', 'running'),
                    done('lens-b', 'running'),
                ],
            }),
        );
        await t.record(
            event('completed', {
                specialists: [
                    done('lens-a', 'success', 1),
                    done('lens-b', 'failed'),
                ],
            }),
        );

        expect(calls).toEqual([
            { op: 'create', label: 'Specialist Agents — running 2 agents' },
            {
                op: 'update',
                id: 'row-1',
                status: AutomationStatus.PARTIAL_ERROR,
                label: 'Specialist Agents — 1 of 2 ran · 1 finding',
            },
        ]);
    });

    it('waits for the row to exist before the final write, even when both arrive at once', async () => {
        const { writer, calls } = fakeWriter(20);
        const t = new SpecialistsTimeline(writer);

        void t.record(
            event('started', { specialists: [done('lens-a', 'running')] }),
        );
        await t.record(
            event('completed', { specialists: [done('lens-a', 'success', 1)] }),
        );

        expect(calls.map((c) => [c.op, c.id])).toEqual([
            ['create', undefined],
            ['update', 'row-1'],
        ]);
    });

    it('keeps one row for every batch of a chunked review', async () => {
        const { writer, calls } = fakeWriter();
        const t = new SpecialistsTimeline(writer);

        for (const batch of [1, 2]) {
            await t.record(
                event('started', {
                    specialists: [done('lens-a', 'running', 0, batch)],
                }),
            );
            await t.record(
                event('completed', {
                    specialists: [done('lens-a', 'success', 1, batch)],
                }),
            );
        }

        expect(calls.filter((c) => c.op === 'create')).toHaveLength(1);
        expect(calls[calls.length - 1]).toMatchObject({
            status: AutomationStatus.SUCCESS,
            label: 'Specialist Agents — 1 ran · 2 findings',
        });
    });

    it('keeps the batches that ran, as a partial error, when the generalist failed on another', async () => {
        const { writer, calls } = fakeWriter();
        const t = new SpecialistsTimeline(writer);

        await t.record(
            event('started', {
                specialists: [done('lens-a', 'running', 0, 1)],
            }),
        );
        await t.record(
            event('error', {
                batchIndex: 1,
                specialistsStoppedByGeneralist: true,
            }),
        );
        await t.record(
            event('started', {
                specialists: [done('lens-a', 'running', 0, 2)],
            }),
        );
        await t.record(
            event('completed', {
                specialists: [done('lens-a', 'success', 2, 2)],
            }),
        );

        expect(calls[calls.length - 1]).toMatchObject({
            status: AutomationStatus.PARTIAL_ERROR,
            label: 'Specialist Agents — 1 ran · 2 findings · 1 batch stopped because the Generalist Agent failed',
        });
    });

    it('marks the row skipped when the generalist failed', async () => {
        const { writer, calls } = fakeWriter();
        const t = new SpecialistsTimeline(writer);

        await t.record(
            event('started', { specialists: [done('lens-a', 'running')] }),
        );
        await t.record(
            event('error', { specialistsStoppedByGeneralist: true }),
        );

        expect(calls[calls.length - 1]).toMatchObject({
            op: 'update',
            status: AutomationStatus.SKIPPED,
        });
    });

    it('flush waits for queued async writes to settle', async () => {
        const { writer, calls } = fakeWriter(15);
        const t = new SpecialistsTimeline(writer);

        void t.record(
            event('started', { specialists: [done('lens-a', 'running')] }),
        );
        void t.record(
            event('completed', {
                specialists: [done('lens-a', 'success', 1)],
            }),
        );

        await t.flush();

        expect(calls).toHaveLength(2);
        expect(calls[1]).toMatchObject({
            op: 'update',
            status: AutomationStatus.SUCCESS,
        });
    });

    it('closePending finalizes an in-progress specialist row, marks still-running entries stopped, and drops late events', async () => {
        const updates: Array<{ status: AutomationStatus; metadata: any }> = [];
        const t = new SpecialistsTimeline({
            create: jest.fn().mockResolvedValue('row-1'),
            update: jest.fn(async (_uuid, data) => {
                updates.push({ status: data.status, metadata: data.metadata });
            }),
        });

        await t.record(
            event('completed', {
                specialists: [done('lens-a', 'success', 2, 1)],
            }),
        );
        void t.record(
            event('started', {
                specialists: [done('lens-a', 'running', 0, 2)],
            }),
        );
        await t.closePending(
            AutomationStatus.SKIPPED,
            'Review pass abandoned',
        );
        void t.record(
            event('completed', {
                specialists: [done('lens-a', 'success', 3, 2)],
            }),
        );
        await t.flush();

        const last = updates[updates.length - 1];
        expect(last.status).toBe(AutomationStatus.SKIPPED);
        expect(last.metadata.label).toBe(
            'Specialist Agents — running 1 agents (Review pass abandoned)',
        );
        expect(last.metadata.specialists).toEqual([
            expect.objectContaining({
                label: 'lens-a',
                batchIndex: 1,
                status: 'success',
                kept: 2,
            }),
            expect.objectContaining({
                label: 'lens-a',
                batchIndex: 2,
                status: 'stopped',
            }),
        ]);
    });

    it('keeps the shared row IN_PROGRESS across batch boundaries when batchTotal > 1 so monotonic CodeReviewExecutionService accepts batch 2 (#48)', async () => {
        const persisted = new Map<string, any>();
        let seq = 1;
        const repo = {
            create: jest.fn(async (data: any) => {
                const row = { uuid: `row-${seq++}`, ...data };
                persisted.set(row.uuid, row);
                return row;
            }),
            findOne: jest.fn(async ({ uuid }: any) => {
                const row = persisted.get(uuid);
                return row ? { ...row } : null;
            }),
            update: jest.fn(async (filter: any, data: any) => {
                const row = persisted.get(filter.uuid);
                if (!row) return null;
                if (filter.status && row.status !== filter.status) return null;
                Object.assign(row, data);
                return { ...row };
            }),
            find: jest.fn(),
            findManyByAutomationExecutionIds: jest.fn(),
            delete: jest.fn(),
            existsByAutomationExecutionAndStageStatus: jest.fn(),
        };
        const codeReviewExecutionService = new CodeReviewExecutionService(
            repo as any,
        );

        const statusesSeen: AutomationStatus[] = [];
        const t = new SpecialistsTimeline({
            create: async (label, metadata) => {
                const created = await codeReviewExecutionService.create({
                    automationExecution: { uuid: 'exec-1' },
                    status: AutomationStatus.IN_PROGRESS,
                    message: label,
                    stageName: 'AgentReview::specialists',
                    metadata,
                } as any);
                statusesSeen.push(created!.status);
                return created?.uuid;
            },
            update: async (uuid, data) => {
                const updated = await codeReviewExecutionService.updateById(
                    uuid,
                    data as any,
                );
                if (updated) {
                    statusesSeen.push(updated.status);
                }
                return Boolean(updated);
            },
        });

        await t.record(
            event('started', {
                batchIndex: 1,
                batchTotal: 2,
                specialists: [done('lens-a', 'running', 0, 1)],
            }),
        );
        await t.record(
            event('completed', {
                batchIndex: 1,
                batchTotal: 2,
                specialists: [done('lens-a', 'success', 1, 1)],
            }),
        );

        // After batch 1 of 2 finishes, the persisted row must STILL be IN_PROGRESS with no finishedAt.
        const midRow = persisted.get('row-1');
        expect(midRow.status).toBe(AutomationStatus.IN_PROGRESS);
        expect(midRow.finishedAt).toBeUndefined();

        await t.record(
            event('started', {
                batchIndex: 2,
                batchTotal: 2,
                specialists: [done('lens-a', 'running', 0, 2)],
            }),
        );
        expect(persisted.get('row-1').status).toBe(
            AutomationStatus.IN_PROGRESS,
        );
        expect(persisted.get('row-1').message).toBe(
            'Specialist Agents — running 1 agents',
        );

        await t.record(
            event('completed', {
                batchIndex: 2,
                batchTotal: 2,
                specialists: [done('lens-a', 'success', 2, 2)],
            }),
        );

        const finalRow = persisted.get('row-1');
        expect(finalRow.status).toBe(AutomationStatus.SUCCESS);
        expect(finalRow.finishedAt).toBeInstanceOf(Date);
        expect(finalRow.message).toBe(
            'Specialist Agents — 1 ran · 3 findings',
        );
        expect(statusesSeen).toEqual([
            AutomationStatus.IN_PROGRESS,
            AutomationStatus.IN_PROGRESS,
            AutomationStatus.IN_PROGRESS,
            AutomationStatus.SUCCESS,
        ]);
    });

    it('stays IN_PROGRESS when batch 1 of 2 is stopped by generalist and finishes PARTIAL_ERROR after batch 2 (#48)', async () => {
        const { writer, calls } = fakeWriter();
        const t = new SpecialistsTimeline(writer);

        await t.record(
            event('started', {
                batchIndex: 1,
                batchTotal: 2,
                specialists: [done('lens-a', 'running', 0, 1)],
            }),
        );
        await t.record(
            event('error', {
                batchIndex: 1,
                batchTotal: 2,
                specialistsStoppedByGeneralist: true,
            }),
        );

        expect(calls[calls.length - 1]).toMatchObject({
            op: 'update',
            status: AutomationStatus.IN_PROGRESS,
        });

        await t.record(
            event('started', {
                batchIndex: 2,
                batchTotal: 2,
                specialists: [done('lens-a', 'running', 0, 2)],
            }),
        );
        await t.record(
            event('completed', {
                batchIndex: 2,
                batchTotal: 2,
                specialists: [done('lens-a', 'success', 2, 2)],
            }),
        );

        expect(calls[calls.length - 1]).toMatchObject({
            status: AutomationStatus.PARTIAL_ERROR,
            label: 'Specialist Agents — 1 ran · 2 findings · 1 batch stopped because the Generalist Agent failed',
        });
    });

    it('finalizes as SUCCESS on stage exit when a later batch had zero lens work (#48)', async () => {
        const { writer, calls } = fakeWriter();
        const t = new SpecialistsTimeline(writer);

        await t.record(
            event('started', {
                batchIndex: 1,
                batchTotal: 2,
                specialists: [done('lens-a', 'running', 0, 1)],
            }),
        );
        await t.record(
            event('completed', {
                batchIndex: 1,
                batchTotal: 2,
                specialists: [done('lens-a', 'success', 2, 1)],
            }),
        );
        // Batch 2 had no patch text so it never emitted a specialist event.
        await t.closePending(
            AutomationStatus.ERROR,
            'Agent finished without a terminal status',
        );

        expect(calls[calls.length - 1]).toMatchObject({
            op: 'update',
            status: AutomationStatus.SUCCESS,
            label: 'Specialist Agents — 1 ran · 2 findings',
        });
    });

    it('retries the settled SUCCESS summary on closePending after a transient update failure instead of marking ERROR (#48)', async () => {
        let failFinalWrite = true;
        const updates: Array<{ status: AutomationStatus; metadata: any }> = [];
        const t = new SpecialistsTimeline({
            create: jest.fn().mockResolvedValue('row-1'),
            update: jest.fn(async (_uuid, data) => {
                if (failFinalWrite) {
                    failFinalWrite = false;
                    return false;
                }
                updates.push({ status: data.status, metadata: data.metadata });
                return true;
            }),
        });

        await t.record(
            event('started', {
                specialists: [done('lens-a', 'running')],
            }),
        );
        await t.record(
            event('completed', {
                specialists: [done('lens-a', 'success', 2)],
            }),
        );
        await t.closePending(
            AutomationStatus.ERROR,
            'Agent finished without a terminal status',
        );

        expect(updates).toHaveLength(1);
        expect(updates[0].status).toBe(AutomationStatus.SUCCESS);
        expect(updates[0].metadata.label).toBe(
            'Specialist Agents — 1 ran · 2 findings',
        );
        expect(updates[0].metadata.specialists).toEqual([
            expect.objectContaining({
                label: 'lens-a',
                status: 'success',
                kept: 2,
            }),
        ]);
    });

    it('marks PARTIAL_ERROR (not SUCCESS) when batch 1 succeeded and batch 2 failed before starting lenses (#48)', async () => {
        const { writer, calls } = fakeWriter();
        const t = new SpecialistsTimeline(writer);

        await t.record(
            event('started', {
                batchIndex: 1,
                batchTotal: 2,
                specialists: [done('lens-a', 'running', 0, 1)],
            }),
        );
        await t.record(
            event('completed', {
                batchIndex: 1,
                batchTotal: 2,
                specialists: [done('lens-a', 'success', 2, 1)],
            }),
        );
        await t.closePending(
            AutomationStatus.ERROR,
            'Agent review failed before completing',
        );

        expect(calls[calls.length - 1]).toMatchObject({
            op: 'update',
            status: AutomationStatus.PARTIAL_ERROR,
            label: 'Specialist Agents — 1 ran · 2 findings (Agent review failed before completing)',
        });
    });
});
