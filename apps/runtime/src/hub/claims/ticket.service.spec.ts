import { boundKeyOfSetup } from '@libs/runtime/placement/candidate-pools';
import { claimIdFor } from '../../shared/claim-id';
import type {
    PhysicalAdmissionRequest,
    PhysicalAdmissionTicket,
} from '../../shared/admission/admission-contract';
import { CellMemoryBook } from './cell-memory';
import { TicketService } from './ticket.service';
import { PhysicalAdmissionRequestSchema } from '../http/admission.schema';

const identity = {
    organizationId: 'org',
    kind: 'run' as const,
    key: 'run',
    generation: 1,
    ticketOwnerToken: 'owner',
};
const request: PhysicalAdmissionRequest = {
    ...identity,
    executionId: 'execute',
    deadlineAt: new Date(60_000).toISOString(),
    members: [
        { side: 'base', idempotencyKey: 'run:base:1' },
        { side: 'pr', idempotencyKey: 'run:pr:1' },
    ],
};
function fixture() {
    let now = 1_000;
    let conn: any = { sessionEpoch: 'epoch' };
    const row: any = {
        ...identity,
        executionId: 'execute',
        deadlineAt: request.deadlineAt,
        state: 'reserved',
        payload: {
            kind: 'run',
            request: { runId: 'run', attempt: 1, environment: { environmentId: 'env', imageId: 'image' }, pullRequest: { baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40) } },
        },
        ticket: null,
    };
    const ownership = {
        owns: jest.fn(async (_: unknown) => true),
        get: jest.fn(async (_: unknown) => row),
    };
    const directory = {
        matches: jest.fn(async () => true),
        pin: jest.fn(async () => true),
        release: jest.fn(async () => {}),
        retarget: jest.fn(async () => true),
        reserve: jest.fn(),
    };
    const releaseClaim = jest.fn(async (_: unknown) => {});
    const book = new CellMemoryBook();
    book.reset('cell', 'epoch');
    book.report(
        'cell',
        {
            allocatableMb: 32_768,
            committedMb: 0,
            bootMb: 12_288,
            readyMb: 2_048,
        },
        [],
        now,
        4,
        'epoch',
    );
    const session: any = {
        sessionEpoch: 'epoch',
        replicaId: 'replica',
        owner: 'kodus',
        driver: 'docker-gvisor',
        isolation: 'gvisor',
    };
    const service = new TicketService(
        book,
        { get: () => conn } as any,
        { session: async () => session } as any,
        { replicaId: 'replica', ownership, directory, releaseClaim, now: () => now },
    );
    const reserve = async () => {
        const r = await service.reserve('cell', request);
        if (r.status !== 'reserved') throw new Error(JSON.stringify(r));
        return r.ticket;
    };
    return {
        service,
        book,
        row,
        session,
        ownership,
        directory,
        releaseClaim,
        reserve,
        setConn: (c: any) => {
            conn = c;
        },
        setNow: (n: number) => {
            now = n;
        },
    };
}
const input = (t: PhysicalAdmissionTicket, side: 'base' | 'pr' = 'base') => ({
    organizationId: t.organizationId,
    runId: t.key,
    ref: { side, sha: (side === 'base' ? 'a' : 'b').repeat(40) }, environmentId: 'env', consumer: 'runtime', imageId: 'image',
    idempotencyKey: `run:${side}:1`,
});

describe('TicketService', () => {
    // JSONB returns keys in a different order from Zod's wire object. Equal
    // budgets used to be rejected as owner_changed before either claim booted.
    it('reserves equivalent JSONB and wire sizes without comparing property order', async () => {
        const f = fixture();
        f.row.payload.request.environment.size = { cpus: 1, memoryMb: 1024 };
        f.row.ticketOwnerToken = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a';
        f.session.maxClaimSize = { memoryMb: 2048, cpus: 2 };
        const wire = PhysicalAdmissionRequestSchema.parse({
            ...request,
            ticketOwnerToken: '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a',
            size: f.row.payload.request.environment.size,
        });
        expect(Object.keys(wire.size!)).not.toEqual(Object.keys(f.row.payload.request.environment.size));
        expect(await f.service.reserve('cell', wire)).toMatchObject({ status: 'reserved' });
        expect(await f.service.reserve('cell', { ...wire, size: { memoryMb: 1024, cpus: 2 } })).toMatchObject({ status: 'refused', reason: 'owner_changed' });
    });

    it('refuses another organization’s suite host before pinning memory', async () => {
        const f = fixture();
        f.session.boundKey = 'suite:other/suite-1/0';
        expect(await f.service.reserve('cell', request)).toEqual({ status: 'refused', reason: 'unavailable', retryable: true });
        expect(f.directory.pin).not.toHaveBeenCalled();
    });

    it('never reserves on a cell whose isolation is below the minimum asked: refused for good, not owner_changed', async () => {
        const f = fixture();
        f.session.isolation = 'sandboxed-container';
        expect(await f.service.reserve('cell', { ...request, isolation: 'vm' })).toEqual({ status: 'refused', reason: 'isolation_unavailable', retryable: false });
        expect(f.directory.pin).not.toHaveBeenCalled();
        expect(await f.service.reserve('cell', { ...request, isolation: 'kernel' })).toMatchObject({ status: 'reserved' });
    });

    it('authorizes the same sized claim after JSONB reorders its stored fields', async () => {
        const f = fixture();
        const ticket = await f.reserve();
        await f.service.redeem(ticket);
        f.row.payload.request.environment.size = { cpus: 1, memoryMb: 12_288 };
        expect(await f.service.authorizeAcquire(ticket, { ...input(ticket), size: { memoryMb: 12_288, cpus: 1 } })).toBe(true);
        expect(await f.service.authorizeAcquire(ticket, { ...input(ticket), size: { memoryMb: 12_288, cpus: 2 } })).toBe(false);
        expect(await f.service.authorizeAcquire(ticket, { ...input(ticket), size: { memoryMb: 1024, cpus: 1 } })).toBe(false);
        expect(await f.service.authorizeAcquire(ticket, input(ticket))).toBe(false);
    });

    it('permits slot-only tickets only for an explicit aws VM session and fences legacy slots', async () => {
        const f = fixture();
        f.book.report('cell', undefined, [], 1_000, 2, 'epoch');
        expect(await f.service.reserve('cell', request)).toMatchObject({
            status: 'refused',
            reason: 'unavailable',
        });
        f.session.driver = 'aws-ec2';
        expect(await f.service.reserve('cell', request)).toMatchObject({
            status: 'refused',
            reason: 'unavailable',
        });
        f.session.isolation = 'vm';
        const ticket = await f.reserve();
        expect(f.book.ticketOf(ticket)?.bootMb).toBe(0);
        expect(
            f.book.admit(
                'cell',
                { claimId: 'legacy', side: 'setup', consumer: 'setup' },
                1_001,
            ),
        ).toMatchObject({ kind: 'wait' });
        expect(await f.service.redeem(ticket)).toBe(true);
        expect(await f.service.authorizeAcquire(ticket, input(ticket))).toBe(
            true,
        );
        expect(f.service.consume(ticket, ticket.members[0].claimId)).toBe(true);
    });
    it('binds requests to durable ownership, exact members and payload', async () => {
        const f = fixture();
        expect(
            await f.service.reserve('cell', {
                ...request,
                members: [request.members[0]],
            }),
        ).toMatchObject({ status: 'refused', reason: 'owner_changed' });
        expect(
            await f.service.reserve('cell', {
                ...request,
                executionId: 'other',
            }),
        ).toMatchObject({ status: 'refused', reason: 'owner_changed' });
        f.ownership.owns.mockResolvedValue(false);
        expect(await f.service.reserve('cell', request)).toMatchObject({
            status: 'refused',
            reason: 'owner_changed',
        });
        expect(f.book.view('cell')?.pendingMb).toBe(0);
    });
    it('reserves idempotently, redeems whole pair and keeps the cold base charge', async () => {
        const f = fixture();
        const ticket = await f.reserve();
        expect(await f.reserve()).toEqual(ticket);
        expect(await f.service.authorizeAcquire(ticket, input(ticket))).toBe(
            false,
        );
        expect(await f.service.redeem(ticket)).toBe(true);
        expect(await f.service.authorizeAcquire(ticket, input(ticket))).toBe(
            true,
        );
        expect(f.service.prepare(ticket, ticket.members[0].claimId)).toBe(true);
        expect(f.book.view('cell')?.pendingMb).toBe(24_576);
        expect(
            f.book.admit(
                'cell',
                {
                    claimId: ticket.members[0].claimId,
                    side: 'base',
                    consumer: 'runtime',
                },
                1_001,
            ),
        ).toMatchObject({ needMb: 12_288 });
        expect(
            await f.service.authorizeAcquire(ticket, {
                ...input(ticket),
                size: { memoryMb: 12_288, cpus: 99 },
            }),
        ).toBe(false);
    });
    it('binds expensive work to the accepted consumer, environment, image and side commit', async () => {
        const f = fixture(); const ticket = await f.reserve(); await f.service.redeem(ticket);
        for (const patch of [{ consumer: 'setup' }, { environmentId: 'other' }, { imageId: 'other' }, { ref: { side: 'base', sha: 'c'.repeat(40) } }]) {
            expect(await f.service.authorizeAcquire(ticket, { ...input(ticket), ...patch })).toBe(false);
        }
    });
    it('refuses an old local connection after another replica replaces the persisted session', async () => {
        const f = fixture(); const ticket = await f.reserve(); await f.service.redeem(ticket);
        f.session.sessionEpoch = 'new-replica-epoch'; f.session.replicaId = 'new-replica';
        expect(await f.service.redeem(ticket)).toBe(false);
        expect(await f.service.authorizeAcquire(ticket, input(ticket))).toBe(false);
        f.session.sessionEpoch = ticket.sessionEpoch;
        expect(await f.service.redeem(ticket)).toBe(false);
        expect(await f.service.authorizeAcquire(ticket, input(ticket))).toBe(false);
    });

    it('fails closed after restart, epoch replacement or ownership changing during an await', async () => {
        const f = fixture();
        const ticket = await f.reserve();
        f.row.ticket = ticket;
        f.book.reset('cell', 'epoch');
        expect(await f.service.reserve('cell', request)).toMatchObject({
            status: 'refused',
            reason: 'ticket_expired',
        });
        const g = fixture();
        const t = await g.reserve();
        g.directory.pin.mockImplementationOnce(async () => {
            g.setConn({ sessionEpoch: 'replaced' });
            return true;
        });
        expect(await g.service.redeem(t)).toBe(false);
        expect(g.service.consume(t, t.members[0].claimId)).toBe(false);
    });
    it('requires current durable ownership before every write and retains started shadows after cancellation', async () => {
        const f = fixture();
        const ticket = await f.reserve();
        await f.service.redeem(ticket);
        f.service.consume(ticket, ticket.members[0].claimId);
        f.row.ticketOwnerToken = 'replacement';
        await f.service.cancel(ticket); // a different physical owner cannot cancel this ticket
        f.row.ticketOwnerToken = ticket.ticketOwnerToken;
        expect(f.releaseClaim).not.toHaveBeenCalled();
        f.row.state = 'cancelled';
        await expect(f.service.cancel(ticket)).rejects.toThrow('member_cleanup_pending');
        expect(f.releaseClaim).toHaveBeenCalledWith({
            claimId: ticket.members[0].claimId,
            organizationId: 'org',
            runId: 'run',
        });
        f.book.forget('cell', ticket.members[0].claimId);
        expect(f.book.view('cell')?.pendingMb).toBe(12_288);
        expect(f.service.consume(ticket, ticket.members[1].claimId)).toBe(
            false,
        );
        expect(f.directory.release).not.toHaveBeenCalled();
        f.service.noteReleased('cell', ticket.members[0].claimId);
        f.book.report('cell', { allocatableMb: 32_768, committedMb: 0, bootMb: 12_288, readyMb: 2_048 }, [], 2_000, 4, 'epoch');
        await f.service.cancel(ticket);
        expect(f.directory.release).toHaveBeenCalledTimes(1);
        f.row.ticketOwnerToken = 'new-owner';
        await f.service.cancel(ticket);
        expect(f.directory.release).toHaveBeenCalledTimes(1);
    });
    it('cancels every started setup history member and retargets only exact released children', async () => {
        const f = fixture();
        const setup: PhysicalAdmissionRequest = {
            ...request,
            kind: 'setup',
            key: 'setupkey',
            members: [{ side: 'setup', idempotencyKey: 'setup:setupkey' }],
        };
        f.row.payload = { kind: 'setup', request: { key: 'setupkey' } };
        const result = await f.service.reserve('cell', setup);
        expect(result.status).toBe('reserved');
        const ticket = (result as { ticket: PhysicalAdmissionTicket }).ticket;
        await f.service.redeem(ticket);
        f.service.consume(ticket, ticket.members[0].claimId);
        expect(
            await f.service.retargetSetup(ticket, 'setup:setupkey:learn-1'),
        ).toEqual({ ok: false, reason: 'member_cleanup_pending' });
        f.service.noteReleased('cell', ticket.members[0].claimId);
        f.setNow(2_000);
        f.book.forget('cell', ticket.members[0].claimId);
        f.book.report(
            'cell',
            {
                allocatableMb: 32_768,
                committedMb: 0,
                bootMb: 12_288,
                readyMb: 2_048,
            },
            [],
            2_000,
            4,
            'epoch',
        );
        expect(
            await f.service.retargetSetup(ticket, 'setup:setupkey:learn-1'),
        ).toEqual({ ok: true });
        const child = claimIdFor('org', 'setup:setupkey:learn-1');
        f.service.consume(ticket, child);
        f.row.state = 'completed';
        await expect(f.service.cancel(ticket)).rejects.toThrow('member_cleanup_pending');
        expect(
            f.releaseClaim.mock.calls.map(([r]: any[]) => r.claimId),
        ).toEqual([ticket.members[0].claimId, child]);
    });

    describe('a side on a host of its own (a pair that does not fit one host)', () => {
        const base = { ...request, members: [request.members[0]], size: { memoryMb: 8192, cpus: 4 } };
        const sideHost = (f: ReturnType<typeof fixture>, side: 'base' | 'pr' = 'base') => {
            f.row.payload.request.environment.size = { memoryMb: 8192, cpus: 4 };
            f.session.boundKey = `run:org/run/${side}`;
            f.session.maxClaimSize = { memoryMb: 12_288, cpus: 6 };
            // A 16 GB host: allocatable 14 GB, so two 8 GB sides never fit it together.
            f.book.report('cell', { allocatableMb: 14_336, committedMb: 0, bootMb: 4_096, readyMb: 2_048 }, [], 1_000, 4, 'epoch');
        };

        // Behavior: the pair as one ticket is refused for good on the 14 GB host; one side alone is reserved at the whole host's grant.
        it('reserves one side at the whole host grant where the pair itself is refused', async () => {
            const f = fixture();
            sideHost(f);
            expect(await f.service.reserve('cell', { ...base, members: request.members })).toMatchObject({ status: 'refused', reason: 'pair_too_large', retryable: false });
            const reserved = await f.service.reserve('cell', base);
            expect(reserved).toMatchObject({ status: 'reserved', ticket: { size: { memoryMb: 12_288, cpus: 6 }, members: [{ side: 'base' }] } });
            expect(f.book.ticketOf((reserved as any).ticket)?.bootMb).toBe(12_288);
        });

        // Behavior: nothing is set aside for the other side: the host holds its one claim's grant and no more.
        it('sets nothing aside for the other side', async () => {
            const f = fixture();
            sideHost(f);
            await f.service.reserve('cell', base);
            expect(f.book.view('cell')?.pendingMb).toBe(12_288);
        });

        // Behavior: the side's claim asks the whole host's grant, and nothing else.
        it('authorizes the acquire only at the whole host grant', async () => {
            const f = fixture();
            sideHost(f);
            const ticket = (await f.service.reserve('cell', base)) as any;
            await f.service.redeem(ticket.ticket);
            expect(await f.service.authorizeAcquire(ticket.ticket, { ...input(ticket.ticket), size: { memoryMb: 12_288, cpus: 6 } })).toBe(true);
            expect(await f.service.authorizeAcquire(ticket.ticket, { ...input(ticket.ticket), size: { memoryMb: 8192, cpus: 4 } })).toBe(false);
            // A ticket whose size was edited on the wire is not the one this hub holds.
            expect(await f.service.authorizeAcquire({ ...ticket.ticket, size: { memoryMb: 8192, cpus: 4 } }, { ...input(ticket.ticket), size: { memoryMb: 8192, cpus: 4 } })).toBe(false);
        });

        // Behavior (dev 2026-12-16): a large side asked 32768 MB on its own 32 GB VM whose cell grants 29729 MB and was refused
        // size_unavailable. The size IS the VM: on its own host the side is reserved at the cell's grant, below the preset.
        it("reserves a side whose preset is above the cell's grant at that grant, on its own host only", async () => {
            const f = fixture();
            f.row.payload.request.environment.size = { memoryMb: 32_768, cpus: 4 };
            f.session.boundKey = 'run:org/run/base';
            f.session.maxClaimSize = { memoryMb: 29_729, cpus: 4 };
            f.book.report('cell', { allocatableMb: 30_000, committedMb: 0, bootMb: 4_096, readyMb: 2_048 }, [], 1_000, 4, 'epoch');
            const large = { ...base, size: { memoryMb: 32_768, cpus: 4 } };
            expect(await f.service.reserve('cell', large)).toMatchObject({ status: 'reserved', ticket: { size: { memoryMb: 29_729, cpus: 4 } } });
            // The pair on one shared cell keeps the old bound: a preset above the grant is refused.
            const g = fixture();
            g.row.payload.request.environment.size = { memoryMb: 32_768, cpus: 4 };
            g.session.maxClaimSize = { memoryMb: 29_729, cpus: 4 };
            expect(await g.service.reserve('cell', { ...request, size: { memoryMb: 32_768, cpus: 4 } })).toMatchObject({ status: 'refused', reason: 'size_unavailable' });
        });

        it("reserves an environment's own setup and a template build's setup at the grant of the host bound to them", async () => {
            const setupAsk = (boundKey?: string): PhysicalAdmissionRequest => ({ ...request, kind: 'setup', key: 'setupkey', members: [{ side: 'setup', idempotencyKey: 'setup:setupkey' }], size: { memoryMb: 32_768, cpus: 4 }, ...(boundKey ? { boundKey } : { setupKey: 'setupkey' }) });
            for (const [boundKey, cellKey] of [[undefined, boundKeyOfSetup('org', 'setupkey')], ['template:org/env', 'template:org/env']] as const) {
                const f = fixture();
                f.row.payload = { kind: 'setup', request: { key: 'setupkey', machineSize: { memoryMb: 32_768, cpus: 4 }, ...(boundKey ? { boundKey } : {}) } };
                f.session.boundKey = cellKey;
                f.session.maxClaimSize = { memoryMb: 29_729, cpus: 4 };
                f.book.report('cell', { allocatableMb: 30_000, committedMb: 0, bootMb: 4_096, readyMb: 2_048 }, [], 1_000, 4, 'epoch');
                expect(await f.service.reserve('cell', setupAsk(boundKey))).toMatchObject({ status: 'reserved', ticket: { size: { memoryMb: 29_729, cpus: 4 } } });
                // Another setup's host is not its own: the preset is compared to the grant, as before.
                f.session.boundKey = boundKeyOfSetup('org', 'another');
                expect(await f.service.reserve('cell', setupAsk(boundKey))).toMatchObject({ status: 'refused' });
            }
        });

        // Behavior: a side is only ever reserved on the host bound to that side.
        it('refuses a side on a host that is not bound to it', async () => {
            const f = fixture();
            sideHost(f, 'pr');
            expect(await f.service.reserve('cell', base)).toMatchObject({ status: 'refused', reason: 'owner_changed' });
            f.session.boundKey = undefined;
            expect(await f.service.reserve('cell', base)).toMatchObject({ status: 'refused', reason: 'owner_changed' });
        });
    });
});
