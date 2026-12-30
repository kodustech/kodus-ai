import { randomUUID } from 'crypto';

import { OutboxMessage } from '../../domain/interfaces/outbox-message.interface';
import { OutboxMessageRepository } from './outbox-message.repository';
import {
    OutboxMessageModel,
    OutboxStatus,
} from './schemas/outbox-message.model';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: jest.fn().mockReturnValue({
        log: jest.fn(),
        debug: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
    }),
}));
// The unit boundary is the transaction manager, not TypeORM's connection bootstrap.
jest.mock('@nestjs/typeorm', () => ({
    InjectRepository: () => () => undefined,
}));
jest.mock('typeorm', () => ({ LessThan: (value: unknown) => value }));
// Real uuids unless a case pins the ones it asserts.
jest.mock('crypto', () => {
    const actual = jest.requireActual('crypto');
    return { ...actual, randomUUID: jest.fn(actual.randomUUID) };
});
jest.mock('./schemas/outbox-message.model', () => ({
    OutboxMessageModel: class {},
    OutboxStatus: { READY: 'READY' },
}));

const message = (n: number): OutboxMessage => ({
    exchange: 'fixture',
    routingKey: 'fixture.run',
    payload: { n },
});

/** A transactional database boundary: nothing becomes visible until its callback commits. */
function fixture(failSave = -1, failUpdate = -1) {
    const visible: any[] = [];
    let writes = 0;
    let updates = 0;
    const local = {
        create: jest.fn((row: unknown) => ({ ...(row as object) })),
        save: jest.fn(async (row: any) => {
            if (++writes === failSave) throw new Error('fixture-save-refused');
            const saved = { ...row, uuid: `row-${writes}` };
            pending.push(saved);
            return saved;
        }),
        update: jest.fn(async () => {
            if (++updates === failUpdate)
                throw new Error('fixture-update-refused');
            return { affected: 1 };
        }),
    };
    const pending: any[] = [];
    const manager = { getRepository: jest.fn(() => local) };
    const transaction = jest.fn(
        async (fn: (m: typeof manager) => Promise<unknown>) => {
            const value = await fn(manager);
            visible.push(...pending);
            return value;
        },
    );
    const global = {
        manager: { transaction },
        save: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
    };
    return {
        repo: new OutboxMessageRepository(global as any),
        local,
        global,
        manager,
        transaction,
        visible,
    };
}

describe('OutboxMessageRepository atomic batch', () => {
    it('persists every row and envelope update using one shared transaction manager', async () => {
        const f = fixture();
        const out = await (f.repo as any).createBatch([
            message(1),
            message(2),
            message(3),
        ]);
        expect(f.transaction).toHaveBeenCalledTimes(1);
        expect(f.manager.getRepository).toHaveBeenCalledWith(
            OutboxMessageModel,
        );
        expect(f.visible).toHaveLength(3);
        expect(out.map((r: any) => r.payload.messageId)).toEqual([
            'row-1',
            'row-2',
            'row-3',
        ]);
        expect(f.local.update).toHaveBeenCalledTimes(3);
        expect(f.global.save).not.toHaveBeenCalled();
    });

    it.each([
        { failSave: 2, failUpdate: -1, refused: 'fixture-save-refused' },
        { failSave: -1, failUpdate: 2, refused: 'fixture-update-refused' },
    ])(
        'rolls back the whole batch if a save or envelope update fails: %j',
        async ({ failSave, failUpdate, refused }) => {
            const f = fixture(failSave, failUpdate);
            await expect(
                (f.repo as any).createBatch([
                    message(1),
                    message(2),
                    message(3),
                ]),
            ).rejects.toThrow(new Error(refused));
            expect(f.transaction).toHaveBeenCalledTimes(1);
            expect(f.visible).toEqual([]);
            expect(f.global.save).not.toHaveBeenCalled();
        },
    );
});

describe('OutboxMessageRepository.createMany', () => {
    let repository: {
        create: jest.Mock;
        save: jest.Mock;
        update: jest.Mock;
    };
    let transactionRepository: {
        create: jest.Mock;
        save: jest.Mock;
        update: jest.Mock;
    };
    let transactionManager: { getRepository: jest.Mock };
    let repo: OutboxMessageRepository;

    const at = new Date('2026-10-31T00:00:00Z');

    const message = (uuid: string, workflowType: string): OutboxMessage => ({
        jobId: uuid,
        exchange: 'workflow.exchange',
        routingKey: `workflow.jobs.resumed.${workflowType}`,
        payload: {
            event_name: 'workflow.jobs.resumed',
            event_version: 1,
            occurred_on: at,
            payload: { jobId: uuid, workflowType },
        },
        nextAttemptAt: at,
    });

    beforeEach(() => {
        const make = () => ({
            // `create` only maps the plain object; `save` is what writes.
            create: jest.fn((value: unknown) => value),
            save: jest.fn(async (rows: unknown) => rows),
            update: jest.fn(),
        });

        repository = make();
        transactionRepository = make();
        transactionManager = {
            getRepository: jest.fn().mockReturnValue(transactionRepository),
        };
        repo = new OutboxMessageRepository(repository as any);
    });

    it('writes the whole batch with one save and no per-row follow-up update', async () => {
        (randomUUID as jest.Mock)
            .mockReturnValueOnce('6f1c2a9e-3b7d-4e05-9a41-0c8d2f6b1e73')
            .mockReturnValueOnce('b84e0d17-52c6-4f9a-8e3b-7a1d5c90f24e');
        const rows = (await repo.createMany([
            message('job-a', 'CODE_REVIEW'),
            message('job-b', 'CHECK_IMPLEMENTATION'),
        ])) as unknown as OutboxMessageModel[];

        // One write for the batch: `create` used to save and then update each
        // row to stamp the envelope with the uuid it had just been given.
        expect(repository.save).toHaveBeenCalledTimes(1);
        expect(repository.save.mock.calls[0][0]).toHaveLength(2);
        expect(repository.update).not.toHaveBeenCalled();

        // The message id is the row uuid, which is what the single-row path
        // ends up storing, and it is known before the insert here.
        expect(rows.map((row) => row.uuid)).toEqual([
            '6f1c2a9e-3b7d-4e05-9a41-0c8d2f6b1e73',
            'b84e0d17-52c6-4f9a-8e3b-7a1d5c90f24e',
        ]);
        for (const [index, row] of rows.entries()) {
            expect(row.payload.messageId).toBe(row.uuid);
            expect(row.status).toBe(OutboxStatus.READY);
            expect(row.exchange).toBe('workflow.exchange');
            expect(row.nextAttemptAt).toBe(at);
            expect(row.job).toEqual({
                uuid: index === 0 ? 'job-a' : 'job-b',
            });
        }

        // The job-specific envelope is kept as the reaper built it.
        expect(rows[0].routingKey).toBe('workflow.jobs.resumed.CODE_REVIEW');
        expect((rows[0].payload as any).payload.workflowType).toBe(
            'CODE_REVIEW',
        );
    });

    it('keeps an explicit uuid when the message carries one', async () => {
        const rows = (await repo.createMany([
            { ...message('job-a', 'CODE_REVIEW'), uuid: 'sticky-uuid' },
        ])) as unknown as OutboxMessageModel[];

        expect(rows[0].uuid).toBe('sticky-uuid');
        expect(rows[0].payload.messageId).toBe('sticky-uuid');
    });

    it('writes on the requeue transaction when one is passed', async () => {
        await repo.createMany(
            [message('job-a', 'CODE_REVIEW')],
            transactionManager as any,
        );

        // The rows have to commit with the requeue, not on their own
        // connection.
        expect(transactionManager.getRepository).toHaveBeenCalledTimes(1);
        expect(transactionRepository.save).toHaveBeenCalledTimes(1);
        expect(repository.save).not.toHaveBeenCalled();
        expect(transactionRepository.update).not.toHaveBeenCalled();
    });

    it('writes nothing for an empty batch', async () => {
        await expect(repo.createMany([])).resolves.toEqual([]);

        expect(repository.create).not.toHaveBeenCalled();
        expect(repository.save).not.toHaveBeenCalled();
    });

    it('propagates a rejection so the caller can roll the requeue back', async () => {
        repository.save.mockRejectedValueOnce(new Error('outbox is down'));

        await expect(
            repo.createMany([message('job-a', 'CODE_REVIEW')]),
        ).rejects.toThrow('outbox is down');
    });
});
