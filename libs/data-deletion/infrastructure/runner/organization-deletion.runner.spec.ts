import { OrganizationDeletionStatus } from '@libs/data-deletion/domain/enums/organization-deletion-status.enum';

import { OrganizationDeletionRunner } from './organization-deletion.runner';
import { DeletionStep, DeletionStepOutcome } from './deletion-step';

const logger = {
    log: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
};
jest.mock('@libs/core/log/logger', () => ({ createLogger: () => logger }));

/** An in-memory deletions table with the repository's lease semantics. */
class FakeRepository {
    row: any;
    leaseLost = false;
    constructor(row: Partial<any> = {}) {
        this.row = {
            uuid: 'del-1',
            organizationId: 'org-1',
            status: OrganizationDeletionStatus.PENDING,
            steps: {},
            report: {},
            createdAt: new Date(),
            ...row,
        };
    }
    claimDue = jest.fn(async (owner: string) => {
        this.row.leaseOwner = owner;
        return { ...this.row, steps: { ...this.row.steps } };
    });
    saveProgress = jest.fn(
        async (_id: string, owner: string, progress: any) => {
            if (this.leaseLost || owner !== this.row.leaseOwner) return false;
            Object.assign(this.row, progress);
            return true;
        },
    );
    extendLease = jest.fn(async () => !this.leaseLost);
    releaseLease = jest.fn(async () => {
        this.row.leaseOwner = null;
    });
}

const step = (
    name: string,
    run: (ctx: any) => Promise<DeletionStepOutcome>,
): DeletionStep => ({ name, run: jest.fn(run) });
const done = async (): Promise<DeletionStepOutcome> => ({ status: 'done' });

function runner(
    repository: FakeRepository,
    steps: DeletionStep[],
    budgetMs = 60_000,
) {
    return new OrganizationDeletionRunner(repository as any, steps, {
        owner: 'runner-test',
        leaseMs: 60_000,
        budgetMs,
    });
}

describe('OrganizationDeletionRunner', () => {
    beforeEach(() => jest.clearAllMocks());

    it('runs every step in order and completes the deletion', async () => {
        const repository = new FakeRepository();
        const order: string[] = [];
        const steps = ['a', 'b', 'c'].map((name) =>
            step(name, async () => {
                order.push(name);
                return { status: 'done' };
            }),
        );

        await runner(repository, steps).tick();

        expect(order).toEqual(['a', 'b', 'c']);
        expect(repository.row.status).toBe(
            OrganizationDeletionStatus.COMPLETED,
        );
        expect(repository.row.completedAt).toBeInstanceOf(Date);
        expect(repository.releaseLease).toHaveBeenCalled();
    });

    it('stops at a step that must wait, and later resumes there without redoing finished steps', async () => {
        const repository = new FakeRepository();
        const until = new Date(Date.now() + 3 * 3_600_000);
        let ready = false;
        const a = step('a', done);
        const b = step('b', async () =>
            ready
                ? { status: 'done' }
                : { status: 'wait', until, reason: 'verify window' },
        );
        const c = step('c', done);

        await runner(repository, [a, b, c]).tick();

        expect(c.run).not.toHaveBeenCalled();
        expect(repository.row.nextAttemptAt).toEqual(until);
        expect(repository.row.steps).toMatchObject({
            a: { status: 'done' },
            b: { status: 'waiting', reason: 'verify window' },
        });
        expect(repository.row.status).toBe(OrganizationDeletionStatus.RUNNING);

        ready = true;
        await runner(repository, [a, b, c]).tick();

        expect(a.run).toHaveBeenCalledTimes(1);
        expect(c.run).toHaveBeenCalledTimes(1);
        expect(repository.row.status).toBe(
            OrganizationDeletionStatus.COMPLETED,
        );
    });

    it('backs off a failing step, and opens an incident from the fifth attempt', async () => {
        const repository = new FakeRepository();
        const failing = step('git', async () => {
            throw new Error('provider 502');
        });

        for (let attempt = 1; attempt <= 5; attempt++) {
            const before = Date.now();
            await runner(repository, [failing]).tick();
            const delay = repository.row.nextAttemptAt.getTime() - before;
            expect(delay).toBeGreaterThanOrEqual(
                Math.min(60_000 * 2 ** (attempt - 1), 3_600_000) - 50,
            );
        }

        expect(repository.row.steps.git).toMatchObject({
            status: 'failing',
            attempts: 5,
            lastError: 'provider 502',
        });
        expect(logger.error).toHaveBeenCalledWith(
            expect.objectContaining({
                message: expect.stringMatching(/incident/i),
                metadata: expect.objectContaining({
                    deletionId: 'del-1',
                    step: 'git',
                    attempts: 5,
                }),
            }),
        );
        expect(repository.row.status).not.toBe(
            OrganizationDeletionStatus.COMPLETED,
        );
    });

    it('stops at once when another runner took the lease', async () => {
        const repository = new FakeRepository();
        const second = step('b', done);
        const first = step('a', async () => {
            repository.leaseLost = true;
            return { status: 'done' };
        });

        await runner(repository, [first, second]).tick();

        expect(second.run).not.toHaveBeenCalled();
    });

    it('hands the rest to the next tick once its time budget is spent', async () => {
        const repository = new FakeRepository();
        const slow = step('a', async () => {
            await new Promise((resolve) => setTimeout(resolve, 30));
            return { status: 'done' };
        });
        const next = step('b', done);

        await runner(repository, [slow, next], 10).tick();

        expect(next.run).not.toHaveBeenCalled();
        expect(repository.row.steps.a.status).toBe('done');
        expect(repository.row.nextAttemptAt.getTime()).toBeLessThanOrEqual(
            Date.now(),
        );
    });

    it('warns operators about a deletion older than a day, naming the step it is stuck on', async () => {
        const repository = new FakeRepository({
            createdAt: new Date(Date.now() - 25 * 3_600_000),
            steps: { a: { status: 'done' } },
        });
        const stuck = step('drain', async () => ({
            status: 'wait',
            until: new Date(Date.now() + 60_000),
            reason: 'unsettled attempts',
        }));

        await runner(repository, [step('a', done), stuck]).tick();

        expect(logger.warn).toHaveBeenCalledWith(
            expect.objectContaining({
                metadata: expect.objectContaining({
                    deletionId: 'del-1',
                    step: 'drain',
                }),
            }),
        );
    });

    it('never tags its logs with the organization id: the log exporter would file them under the deleted organization', async () => {
        const repository = new FakeRepository({
            createdAt: new Date(Date.now() - 25 * 3_600_000),
        });
        const failing = step('b', async () => {
            throw new Error('boom');
        });

        await runner(repository, [step('a', done), failing]).tick();

        const metadata = [
            ...logger.log.mock.calls,
            ...logger.warn.mock.calls,
            ...logger.error.mock.calls,
        ].map(([entry]) => entry.metadata ?? {});
        expect(metadata.length).toBeGreaterThan(2);
        for (const meta of metadata) {
            expect(meta).not.toHaveProperty('organizationId');
            expect(meta).toHaveProperty('deletedOrganizationId', 'org-1');
        }
    });

    it('does nothing when no deletion is due', async () => {
        const repository = new FakeRepository();
        repository.claimDue.mockResolvedValue(undefined);
        const a = step('a', done);

        await runner(repository, [a]).tick();

        expect(a.run).not.toHaveBeenCalled();
    });
});
