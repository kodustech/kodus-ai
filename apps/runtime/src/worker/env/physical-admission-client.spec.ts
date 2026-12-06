import { CellUnavailableError } from '../../shared/errors';
import type { PhysicalAdmissionRequest } from '../../shared/admission/admission-contract';
import { ticketsOf } from '../../shared/admission/admission-contract';
import { HubPhysicalAdmissionClient } from './physical-admission-client';
const req: PhysicalAdmissionRequest = {
    organizationId: 'org',
    kind: 'setup',
    key: 'key',
    generation: 1,
    ticketOwnerToken: 'owner',
    executionId: 'exec',
    deadlineAt: new Date(120_000).toISOString(),
    members: [{ side: 'setup', idempotencyKey: 'setup:key' }],
};
const ticket: any = {
    ...req,
    ticketId: 'ticket',
    cellId: 'cell',
    sessionEpoch: 'epoch',
    expiresAt: req.deadlineAt,
};
function fixture() {
    const hub = {
        post: jest.fn<Promise<any>, any[]>(),
        replicaForCell: jest.fn(async () => 'http://hub'),
    };
    const directory: any = {
        splitsSides: jest.fn(async () => false),
        reserve: jest.fn(async () => ({
            status: 'located',
            cell: {
                cellId: 'cell',
                replicaUrl: 'http://hub',
                sessionEpoch: 'epoch',
            },
        })),
        release: jest.fn(async () => {}),
    };
    return {
        hub,
        directory,
        client: new HubPhysicalAdmissionClient(hub, directory),
    };
}
describe('HubPhysicalAdmissionClient', () => {
    it('never accepts an unknown 2xx cancellation body as cleanup completion', async () => {
        const f = fixture();
        for (const body of [{ status: 'pending' }, { ok: false }, {}, { ok: true, unknown: 'secret' }]) {
            f.hub.post.mockResolvedValue(body);
            await expect(f.client.cancel(ticket)).rejects.toThrow('invalid admission cancellation response');
        }
        f.hub.post.mockResolvedValue({ ok: true });
        await expect(f.client.cancel(ticket)).resolves.toBeUndefined();
    });

    it('posts exact identity and keeps uncertain network reservations', async () => {
        const f = fixture();
        f.hub.post.mockRejectedValue(new CellUnavailableError('lost answer'));
        expect(await f.client.reserve(req)).toEqual({
            status: 'refused',
            reason: 'unavailable',
            retryable: true,
        });
        expect(f.hub.post).toHaveBeenCalledWith(
            'http://hub',
            '/internal/cells/cell/admission/reserve',
            req,
            undefined,
            5_000,
        );
        expect(f.directory.release).not.toHaveBeenCalled();
    });
    it('bounds placement attempts and releases only definite refusals', async () => {
        const f = fixture();
        f.hub.post.mockResolvedValue({
            status: 'refused',
            reason: 'pair_too_large',
            retryable: false,
        });
        expect(await f.client.reserve(req)).toEqual({
            status: 'refused',
            reason: 'no_capacity',
            retryable: true,
        });
        expect(f.hub.post).toHaveBeenCalledTimes(2);
        expect(f.directory.release).toHaveBeenCalledTimes(2);
    });
    it('uses the remaining absolute attempt budget and never opens an expired RPC', async () => {
        const f = fixture(); let now = 0;
        const client = new HubPhysicalAdmissionClient(f.hub, f.directory, () => now);
        f.directory.reserve.mockImplementation(async () => { now = 9_500; return { status: 'located', cell: { cellId: 'cell', replicaUrl: 'http://hub', sessionEpoch: 'epoch' } }; });
        f.hub.post.mockResolvedValue({ status: 'reserved', ticket });
        expect(await client.reserve(req)).toEqual({ status: 'reserved', ticket });
        expect(f.hub.post.mock.calls[0][4]).toBe(500);
        now = 0; f.hub.post.mockClear();
        f.directory.reserve.mockImplementation(async () => { now = 10_000; return { status: 'located', cell: { cellId: 'cell', replicaUrl: 'http://hub', sessionEpoch: 'epoch' } }; });
        expect(await client.reserve(req)).toEqual({ status: 'refused', reason: 'unavailable', retryable: true });
        expect(f.hub.post).not.toHaveBeenCalled(); expect(f.directory.release).not.toHaveBeenCalled();
    });
    it('returns permanent pair refusal only after all eligible cells were examined', async () => {
        const f = fixture(); f.hub.post.mockResolvedValue({ status: 'refused', reason: 'pair_too_large', retryable: false });
        f.directory.reserve.mockResolvedValueOnce({ status: 'located', cell: { cellId: 'cell', replicaUrl: 'http://hub', sessionEpoch: 'epoch' } }).mockResolvedValueOnce({ status: 'refused', reason: 'no_capacity', retryable: true, allCellsTried: true });
        expect(await f.client.reserve(req)).toEqual({ status: 'refused', reason: 'pair_too_large', retryable: false });
    });
    it('fences redemption without a live session and sends immutable refs to retarget/cancel', async () => {
        const f = fixture();
        f.hub.post.mockResolvedValue({ ok: true });
        expect(await f.client.redeem(ticket)).toBe(true);
        expect(
            await f.client.retargetSetup(ticket, 'setup:key:learn-1'),
        ).toEqual({ ok: true });
        expect(f.hub.post).toHaveBeenLastCalledWith(
            'http://hub',
            '/internal/cells/cell/admission/retarget-setup',
            { ticket, idempotencyKey: 'setup:key:learn-1' }, undefined, 5_000,
        );
        await f.client.cancel(ticket);
        f.hub.replicaForCell.mockResolvedValue(null as any);
        expect(await f.client.redeem(ticket)).toBe(false);
        await f.client.cancel(ticket);
        expect(f.directory.release).toHaveBeenCalledWith(ticket);
    });

    describe('a Run whose pair does not fit one host', () => {
        const run: PhysicalAdmissionRequest = {
            ...req,
            kind: 'run',
            key: 'run-1',
            size: { memoryMb: 8192, cpus: 4 },
            members: [
                { side: 'base', idempotencyKey: 'run-1:base:1' },
                { side: 'pr', idempotencyKey: 'run-1:pr:1' },
            ],
        };
        const sideTicket = (side: 'base' | 'pr', cellId: string): any => ({
            ...run,
            ticketId: `ticket-${side}`,
            cellId,
            sessionEpoch: 'epoch',
            expiresAt: run.deadlineAt,
            members: run.members.filter((m) => m.side === side).map((m) => ({ ...m, claimId: `claim-${side}` })),
            size: { memoryMb: 12_288, cpus: 6 },
        });
        const hostOf = (cellId: string) => ({ status: 'located', cell: { cellId, replicaUrl: 'http://hub', sessionEpoch: 'epoch' } });
        const split = () => {
            const f = fixture();
            f.directory.splitsSides.mockResolvedValue(true);
            f.directory.reserve.mockImplementation(async (r: PhysicalAdmissionRequest) => hostOf(r.members[0].side === 'base' ? 'cell-base' : 'cell-pr'));
            f.hub.post.mockImplementation(async (_url: string, path: string, body: any) =>
                path.endsWith('/reserve') ? { status: 'reserved', ticket: sideTicket(body.members[0].side, path.includes('cell-base') ? 'cell-base' : 'cell-pr') } : { ok: true },
            );
            return f;
        };

        // Behavior: one request and one ticket per side, each on the host bound to it; the pair's ticket holds both.
        it('reserves each side alone on its own host and holds both tickets as one', async () => {
            const f = split();
            const result = await f.client.reserve(run);
            expect(f.directory.reserve.mock.calls.map((c) => c[0].members)).toEqual([[run.members[0]], [run.members[1]]]);
            expect(result).toMatchObject({ status: 'reserved', ticket: { ticketId: 'ticket-base', cellId: 'cell-base', sibling: { ticketId: 'ticket-pr', cellId: 'cell-pr' } } });
            if (result.status === 'reserved') expect(ticketsOf(result.ticket).map((t) => [t.cellId, t.members.map((m) => m.side)])).toEqual([['cell-base', ['base']], ['cell-pr', ['pr']]]);
        });

        // Behavior: a side whose host is still starting is a wait for the whole Run, never a refusal for good, and the
        // side that has its host gives it back; the other side was still asked, so its host is demanded too.
        it('waits when one side has no host yet, gives back the other, and still asks both', async () => {
            const f = split();
            f.directory.reserve.mockImplementation(async (r: PhysicalAdmissionRequest) => (r.members[0].side === 'base' ? hostOf('cell-base') : { status: 'refused', reason: 'no_capacity', retryable: true }));
            expect(await f.client.reserve(run)).toEqual({ status: 'refused', reason: 'no_capacity', retryable: true });
            expect(f.directory.reserve).toHaveBeenCalledTimes(2);
            const cancelled = f.hub.post.mock.calls.filter((c) => c[1].endsWith('/cancel')).map((c) => c[2].ticketId);
            expect(cancelled).toEqual(['ticket-base']);
        });

        // Behavior: a pair that fits one host is one request and one ticket, as before.
        it('keeps one request and one ticket for a pair that fits one host', async () => {
            const f = fixture();
            f.hub.post.mockResolvedValue({ status: 'reserved', ticket });
            await f.client.reserve(run);
            expect(f.directory.reserve).toHaveBeenCalledTimes(1);
            expect(f.directory.reserve.mock.calls[0][0].members).toHaveLength(2);
        });

        // Behavior: the pair is redeemed whole, and every side's ticket is cancelled even when one cancel fails.
        it('redeems both tickets, and cancels both even when the first cancel fails', async () => {
            const f = split();
            const paired = { ...sideTicket('base', 'cell-base'), sibling: sideTicket('pr', 'cell-pr') };
            f.hub.post.mockResolvedValue({ ok: true });
            expect(await f.client.redeem(paired)).toBe(true);
            expect(f.hub.post.mock.calls.map((c) => c[2].ticketId)).toEqual(['ticket-base', 'ticket-pr']);
            expect(f.hub.post.mock.calls.every((c) => !('sibling' in c[2]))).toBe(true);
            f.hub.post.mockReset();
            f.hub.post.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({ ok: true });
            await expect(f.client.cancel(paired)).rejects.toThrow('boom');
            expect(f.hub.post.mock.calls.map((c) => c[2].ticketId)).toEqual(['ticket-base', 'ticket-pr']);
        });
    });
});
