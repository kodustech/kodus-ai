import { z } from 'zod';
import type {
    PhysicalAdmissionClient,
    PhysicalAdmissionRequest,
    PhysicalAdmissionResult,
    PhysicalAdmissionTicket,
} from '../../shared/admission/admission-contract';
import { ticketsOf } from '../../shared/admission/admission-contract';
import type { PhysicalAdmissionDirectory } from '../../shared/admission/physical-admission-directory';
import { claimIdFor } from '../../shared/claim-id';
import { CellUnavailableError, MemberCleanupPendingError } from '../../shared/errors';
import type { HubClient } from './hub-environment-runtime';

const CancelledResponse = z.strictObject({ ok: z.literal(true) });

type RetargetResult =
    | { ok: true }
    | {
          ok: false;
          reason: 'member_cleanup_pending' | 'owner_changed' | 'ticket_expired';
      };

/** Bounded placement only: durable admission owns retries and their deadlines. */
export class HubPhysicalAdmissionClient implements PhysicalAdmissionClient {
    constructor(
        private readonly hub: Pick<HubClient, 'post' | 'replicaForCell'>,
        private readonly directory: PhysicalAdmissionDirectory,
        private readonly now: () => number = () => Date.now(),
    ) {}

    async reserve(
        request: PhysicalAdmissionRequest,
    ): Promise<PhysicalAdmissionResult> {
        if (request.kind === 'run' && request.members.length === 2 && (await this.directory.splitsSides(request))) return this.reserveSides(request);
        return this.reserveOne(request);
    }

    /**
     * A Run whose pair does not fit one host (docs/runtime/host-providers.md §4.4): each side is reserved alone, on the
     * host bound to it, and holds its own ticket (the pair's ticket is the base's with the PR's as `sibling`). Both
     * sides are always asked, so both hosts are demanded at once; when one has no host yet, the one that has is
     * given back and the whole attempt waits (a retry finds both, as a held reservation is found again).
     */
    private async reserveSides(request: PhysicalAdmissionRequest): Promise<PhysicalAdmissionResult> {
        const results: PhysicalAdmissionResult[] = [];
        for (const member of request.members) results.push(await this.reserveOne({ ...request, members: [member] }));
        const reserved = results.filter((r): r is Extract<PhysicalAdmissionResult, { status: 'reserved' }> => r.status === 'reserved');
        if (reserved.length === results.length) return { status: 'reserved', ticket: { ...reserved[0].ticket, sibling: reserved[1].ticket } };
        for (const r of reserved) await this.cancel(r.ticket).catch(() => undefined);
        const refusals = results.filter((r): r is Extract<PhysicalAdmissionResult, { status: 'refused' }> => r.status === 'refused');
        return refusals.find((r) => !r.retryable) ?? refusals[0];
    }

    private async reserveOne(
        request: PhysicalAdmissionRequest,
    ): Promise<PhysicalAdmissionResult> {
        const excluded: string[] = [];
        const deadline = this.now() + 10_000;
        let last: PhysicalAdmissionResult = {
            status: 'refused',
            reason: 'no_capacity',
            retryable: true,
        };
        for (let i = 0; i < 2 && this.now() < deadline; i++) {
            const placed = await this.directory.reserve(request, excluded);
            if (placed.status === 'refused')
                return placed.allCellsTried && placed.reason === 'no_capacity'
                    ? last
                    : placed;
            const { cell } = placed;
            const remaining = deadline - this.now();
            if (remaining <= 0) return { status: 'refused', reason: 'unavailable', retryable: true };
            try {
                const result = await this.hub.post<PhysicalAdmissionResult>(
                    cell.replicaUrl,
                    this.path(cell.cellId, 'reserve'),
                    request,
                    undefined,
                    Math.min(5_000, remaining),
                );
                if (result.status === 'reserved') return result;
                await this.directory.release({
                    ...request,
                    ticketId: '',
                    cellId: cell.cellId,
                    sessionEpoch: cell.sessionEpoch,
                    expiresAt: request.deadlineAt,
                    members: request.members.map((m) => ({
                        ...m,
                        claimId: claimIdFor(
                            request.organizationId,
                            m.idempotencyKey,
                        ),
                    })),
                });
                last = result;
                if (
                    ![
                        'pair_too_large',
                        'no_capacity',
                        'size_unavailable',
                        'isolation_unavailable',
                        'unavailable',
                    ].includes(result.reason)
                )
                    return result;
                excluded.push(cell.cellId);
            } catch (e) {
                // A lost answer may have created a ticket: preserve its PG debit until TTL/retry.
                if (e instanceof CellUnavailableError)
                    return {
                        status: 'refused',
                        reason: 'unavailable',
                        retryable: true,
                    };
                throw e;
            }
        }
        return { status: 'refused', reason: 'no_capacity', retryable: true };
    }

    async redeem(ticket: PhysicalAdmissionTicket): Promise<boolean> {
        for (const t of ticketsOf(ticket)) if (!(await this.redeemOne(t))) return false;
        return true;
    }

    private async redeemOne(ticket: PhysicalAdmissionTicket): Promise<boolean> {
        const url = await this.hub.replicaForCell(ticket.cellId);
        if (!url) return false;
        try {
            return (
                (
                    await this.hub.post<{ ok: boolean }>(
                        url,
                        this.path(ticket.cellId, 'redeem'),
                        ticket, undefined, 5_000,
                    )
                ).ok === true
            );
        } catch (e) {
            if (e instanceof CellUnavailableError) return false;
            throw e;
        }
    }

    /** Every side's ticket is cancelled even when one fails; the first failure is thrown after, so the permit stays until all are clean. */
    async cancel(ticket: PhysicalAdmissionTicket): Promise<void> {
        let failure: unknown;
        let pending: unknown;
        for (const t of ticketsOf(ticket)) {
            try {
                await this.cancelOne(t);
            } catch (e) {
                if (e instanceof MemberCleanupPendingError) pending ??= e;
                else failure ??= e;
            }
        }
        if (failure ?? pending) throw failure ?? pending;
    }

    private async cancelOne(ticket: PhysicalAdmissionTicket): Promise<void> {
        const url = await this.hub.replicaForCell(ticket.cellId);
        if (url) {
            const response = await this.hub.post<unknown>(
                url,
                this.path(ticket.cellId, 'cancel'),
                ticket, undefined, 5_000,
            );
            if (!CancelledResponse.safeParse(response).success)
                throw new Error('invalid admission cancellation response');
        }
        // A lost session cannot start unused members; existing claims remain cell-ledger owned.
        else await this.directory.release(ticket);
    }

    async retargetSetup(
        ticket: PhysicalAdmissionTicket,
        idempotencyKey: string,
    ): Promise<RetargetResult> {
        const url = await this.hub.replicaForCell(ticket.cellId);
        return url
            ? this.hub.post<RetargetResult>(
                  url,
                  this.path(ticket.cellId, 'retarget-setup'),
                  { ticket, idempotencyKey }, undefined, 5_000,
              )
            : { ok: false, reason: 'ticket_expired' };
    }

    private path(cellId: string, action: string): string {
        return `/internal/cells/${encodeURIComponent(cellId)}/admission/${action}`;
    }
}
