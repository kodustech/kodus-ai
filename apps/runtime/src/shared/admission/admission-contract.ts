import type { ForkApprovalTokens, RuntimeEnvironmentSetupRequested } from '@libs/runtime/contracts/runtime-commands';
import type { IsolationMinimum } from '@libs/runtime/contracts/isolation';
import type { MachineSize } from '@libs/runtime/contracts/machine-size';
import type { RuntimeRunRequested } from '@libs/runtime/run/run-messages';

export type AdmissionKind = 'run' | 'setup';
export interface AdmissionRef {
    organizationId: string;
    kind: AdmissionKind;
    key: string;
}
/** Physical identity stays stable while a short worker lease changes during repair. */
export interface AdmissionIdentity extends AdmissionRef {
    generation: number;
    ticketOwnerToken: string;
}
export interface AdmissionLease extends AdmissionIdentity {
    leaseToken: string;
    ownerEpoch: number;
    ownerUntil: string;
}

export type AdmissionPayload =
    | {
          kind: 'run';
          request: RuntimeRunRequested;
          options?: { forkApproved?: boolean; queuedAt?: string };
      }
    | { kind: 'setup'; request: RuntimeEnvironmentSetupRequested };

export type AdmissionState =
    | 'awaiting_approval'
    | 'waiting'
    | 'owned'
    | 'reserved'
    | 'dispatched'
    | 'running'
    | 'completed'
    | 'cancelled'
    | 'expired'
    | 'rejected';
export type AdmissionReason =
    | 'no_cell'
    | 'no_capacity'
    | 'org_capacity'
    | 'pair_too_large'
    | 'size_unavailable'
    | 'isolation_unavailable'
    | 'owner_changed'
    | 'ticket_expired'
    | 'global_limit'
    | 'org_limit'
    | 'setup_limit'
    | 'deadline'
    | 'attempt_limit'
    | 'cancelled'
    | 'completed'
    | 'unavailable'
    | 'member_cleanup_pending'
    | HostFailedReason;

/**
 * The host the fleet was asked for gave up (the demand's failure, fleet-store.ts HOST_FAILURES, such as
 * `account_too_small` or `provider_refused`): `host:<failure>`, so the worker ends the Run or the setup with the same
 * host_unavailable words as the placement path (run/host-failure-words.ts), never a bare `unavailable`.
 */
export type HostFailedReason = `host:${string}`;
export const hostFailedReason = (failure: string): HostFailedReason => `host:${failure}`;
/** The fleet's failure a refusal carries, or undefined for any other refusal. */
export const hostFailureOfAdmission = (reason: string | null | undefined): string | undefined => (reason?.startsWith('host:') && reason.length > 5 ? reason.slice(5) : undefined);

export interface PhysicalAdmissionRequest extends AdmissionIdentity {
    executionId: string;
    deadlineAt: string;
    members: Array<{ side: 'base' | 'pr' | 'setup'; idempotencyKey: string }>;
    size?: MachineSize;
    /** The least isolation the claims run under (isolation-architecture.md C1): only a cell that satisfies it is reserved. Absent: any. */
    isolation?: IsolationMinimum;
    /** A template setup (kind 'setup'): placed only on the cell bound to this `template:<org>/<env>` key. */
    boundKey?: string;
    /** An environment's own setup (kind 'setup', no template key): its key, which names its perRun host (`setup:<org>/<hash>`). */
    setupKey?: string;
    /** The setup's environment (kind 'setup'): recorded on the demand, so its host starts from the environment's template. */
    environmentId?: string;
}
export interface PhysicalAdmissionTicket extends AdmissionIdentity {
    ticketId: string;
    cellId: string;
    sessionEpoch: string;
    expiresAt: string;
    members: Array<{
        side: 'base' | 'pr' | 'setup';
        idempotencyKey: string;
        claimId: string;
    }>;
    /**
     * What each claim of this ticket asks: set on a host bound to one side of a Run whose pair does not fit one host
     * (the host is paid whole and nothing else runs there, so the side asks everything the cell grants).
     * Absent: the request's own size.
     */
    size?: MachineSize;
    /**
     * A Run whose pair does not fit one host (docs/runtime/host-providers.md §4.4): the other side's ticket, on that
     * side's own host. Only the worker holds the pair; the hub and the directory only ever see one ticket (`ticketsOf`).
     */
    sibling?: PhysicalAdmissionTicket;
}

/** The tickets a reservation holds, each alone (never nested): one, or one per side when the pair was split across hosts. */
export function ticketsOf(ticket: PhysicalAdmissionTicket): PhysicalAdmissionTicket[] {
    const { sibling, ...own } = ticket;
    return sibling ? [own, ...ticketsOf(sibling)] : [own];
}

/** The ticket that holds a side's claim: its own host's, whichever of the pair's tickets names the side. */
export function ticketOfSide(ticket: PhysicalAdmissionTicket, side: string): PhysicalAdmissionTicket {
    const all = ticketsOf(ticket);
    return all.find((t) => t.members.some((m) => m.side === side)) ?? all[0];
}
export type PhysicalAdmissionResult =
    | { status: 'reserved'; ticket: PhysicalAdmissionTicket }
    | { status: 'refused'; reason: AdmissionReason; retryable: boolean };

export interface AdmissionRecord extends AdmissionIdentity {
    payload: AdmissionPayload | null;
    payloadBytes: number;
    executionId: string | null;
    state: AdmissionState;
    /** Null only during fork approval or on a cancellation tombstone. Set once when admission starts. */
    deadlineAt: string | null;
    approvalDeadlineAt: string | null;
    nextAt: string | null;
    maxAttempts: number;
    leaseToken: string | null;
    ownerEpoch: number;
    ownerUntil: string | null;
    /** Remains counted after lease/ticket expiry and cancellation until explicit cleanup completion. */
    permitHeld: boolean;
    ticket: PhysicalAdmissionTicket | null;
    lastReason: AdmissionReason | null;
    createdAt: string;
    updatedAt: string;
}

export interface AdmissionLimits {
    globalWaiting: number;
    perOrgWaiting: number;
    globalExecuting: number;
    perOrgExecuting: number;
    /** Setups executing at once across the app (RUNTIME_SETUP_CONCURRENCY); default globalExecuting. */
    globalSetups?: number;
    maxAttempts: number;
    maxPayloadBytes?: number;
    globalBacklogBytes?: number;
    orgBacklogBytes?: number;
    /** How long an accepted request may wait for its execution (RUNTIME_QUEUE_TIMEOUT_MS); default ADMISSION_WAIT_MS. */
    waitMs?: number;
}
export const ADMISSION_WAIT_MS = 30 * 60_000;
/** The deadline a request waits for, from the limits it was accepted with. */
export const admissionWaitMs = (limits?: Pick<AdmissionLimits, 'waitMs'>) => limits?.waitMs ?? ADMISSION_WAIT_MS;
export const ADMISSION_APPROVAL_MS = 7 * 24 * 60 * 60_000;
export const ADMISSION_BYTE_LIMITS = {
    maxPayloadBytes: 20 * 1024 * 1024,
    globalBacklogBytes: 256 * 1024 * 1024,
    orgBacklogBytes: 64 * 1024 * 1024,
} as const;

export type AdmissionAcceptResult =
    | { status: 'accepted' | 'existing'; record: AdmissionRecord }
    | { status: 'cancelled'; record: AdmissionRecord }
    | { status: 'conflict' | 'backlog_full' | 'payload_too_large' };
export type AdmissionTakeResult =
    | { status: 'taken'; lease: AdmissionLease; record: AdmissionRecord }
    | { status: 'busy' | 'stale' | 'cancelled' | 'expired' | 'missing' };
export type AdmissionReserveResult =
    | { status: 'reserved'; record: AdmissionRecord }
    | {
          status:
              | 'global_limit'
              | 'org_limit'
              | 'setup_limit'
              | 'stale'
              | 'expired';
      };
export interface AdmissionTransition {
    changed: boolean;
    record: AdmissionRecord | null;
    releasedTicket?: PhysicalAdmissionTicket;
}
export interface AdmissionDue extends AdmissionRef {
    generation: number;
    action: 'approval' | 'attempt' | 'dispatch' | 'finalize';
}

/** All writes are tenant scoped and fenced. No method performs hub or DBOS I/O inside its transaction. */
export interface AdmissionStore {
    accept(
        payload: AdmissionPayload,
        limits: AdmissionLimits,
    ): Promise<AdmissionAcceptResult>;
    get(ref: AdmissionRef): Promise<AdmissionRecord | null>;
    approveRun(
        ref: AdmissionRef,
        tokens?: ForkApprovalTokens,
        limits?: AdmissionLimits,
    ): Promise<AdmissionTransition>;
    cancel(
        ref: AdmissionRef,
        reason?: AdmissionReason,
    ): Promise<AdmissionTransition>;
    take(
        ref: AdmissionRef,
        generation: number,
        leaseMs: number,
    ): Promise<AdmissionTakeResult>;
    defer(
        lease: AdmissionLease,
        reason: AdmissionReason,
        nextAt: string,
    ): Promise<AdmissionTransition>;
    reject(
        lease: AdmissionLease,
        reason: AdmissionReason,
    ): Promise<AdmissionTransition>;
    reserveExecution(
        lease: AdmissionLease,
        limits: AdmissionLimits,
    ): Promise<AdmissionReserveResult>;
    attachTicket(
        lease: AdmissionLease,
        ticket: PhysicalAdmissionTicket,
    ): Promise<AdmissionTransition>;
    markDispatched(lease: AdmissionLease): Promise<AdmissionTransition>;
    startExecution(
        identity: AdmissionIdentity,
        executionId: string,
    ): Promise<AdmissionTransition>;
    /** Call only after terminal execution/claim cleanup is confirmed; expiry alone never frees a permit. */
    finishExecution(
        identity: AdmissionIdentity,
        executionId: string,
    ): Promise<AdmissionTransition>;
    /** Acknowledge only after physical cancellation succeeds; failed cleanup remains discoverable. */
    acknowledgeTicketCleanup(
        identity: AdmissionIdentity,
        ticketId: string,
    ): Promise<AdmissionTransition>;
    owns(identity: AdmissionIdentity): Promise<boolean>;
    /** Internal bounded maintenance scan: only small references, never the request payload. */
    due(limit: number): Promise<AdmissionDue[]>;
}

/** Only closed categories may cross into cleanup logs; never remote text. */
export type AdmissionCleanupFailureReason = 'cell_unavailable' | 'hub_refused' | 'unexpected' | 'store_unavailable';
export type AdmissionCleanupResult =
    | { status: 'done' }
    | { status: 'pending'; reason: 'member_cleanup_pending' }
    | { status: 'failed'; reason: AdmissionCleanupFailureReason };
export type AdmissionFinishResult =
    | { finished: boolean; cleanupFailed: false; cleanupPending?: false }
    | { finished: false; cleanupFailed: false; cleanupPending: true }
    | { finished: boolean; cleanupFailed: true; reason: AdmissionCleanupFailureReason };

/** Worker-facing physical reservation port; implementations never open request credentials. */
export interface PhysicalAdmissionClient {
    reserve(
        request: PhysicalAdmissionRequest,
    ): Promise<PhysicalAdmissionResult>;
    redeem(ticket: PhysicalAdmissionTicket): Promise<boolean>;
    /** Resolves only when done; MemberCleanupPendingError keeps the permit until authoritative absence. */
    cancel(ticket: PhysicalAdmissionTicket): Promise<void>;
}
