import { OrganizationDeletionRow } from '@libs/data-deletion/infrastructure/repositories/organization-deletion.repository';

export const DELETION_STEPS_TOKEN = Symbol.for('OrganizationDeletionSteps');

/** Optional clock for the steps that wait on time; tests pass a fixed one. */
export const DELETION_CLOCK = Symbol.for('OrganizationDeletionClock');
export type DeletionClock = () => Date;

/** One step's persisted state, under `organization_deletions.steps[name]`. */
export interface DeletionStepState {
    status: 'done' | 'waiting' | 'failing';
    attempts?: number;
    lastError?: string;
    reason?: string;
    finishedAt?: string;
    /** Step-owned progress (batch cursors, counts, timestamps). */
    data?: Record<string, unknown>;
}

export type DeletionStepOutcome =
    | { status: 'done'; data?: Record<string, unknown> }
    | {
          status: 'wait';
          until: Date;
          reason: string;
          data?: Record<string, unknown>;
      };

export interface DeletionStepContext {
    deletion: OrganizationDeletionRow;
    deletionId: string;
    organizationId: string;
    /** This step's state from earlier ticks (data, attempts). */
    state: DeletionStepState | undefined;
    /** Every step's state, read-only for cross-step facts (timestamps). */
    steps: Record<string, DeletionStepState>;
    /** The receipt's report; steps add their outcome under their name. */
    report: Record<string, unknown>;
    /** Persists step data mid-step and renews the lease; false = lease lost. */
    checkpoint(data: Record<string, unknown>): Promise<boolean>;
}

/**
 * One step of an organization deletion. Every step is idempotent and
 * resumable: it may run again after a crash, from its saved data.
 */
export interface DeletionStep {
    readonly name: string;
    run(context: DeletionStepContext): Promise<DeletionStepOutcome>;
}
