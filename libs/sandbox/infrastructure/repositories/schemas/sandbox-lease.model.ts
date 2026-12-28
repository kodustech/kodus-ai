import { CoreDocument } from '@libs/core/infrastructure/repositories/model/mongodb';
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Schema as MongooseSchema } from 'mongoose';

// Regex extracted to a module-level const so its inferred type doesn't blow
// past TS's max serialized-type length when used inside a @Prop decorator.
const PR_KEY_REGEX: RegExp =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[^:]+:[^:]+(:[^:]+)?$/i;

/**
 * Cleanup status for local sandbox directories.
 * Tracks the lifecycle of filesystem cleanup after a lease is released.
 */
export const SANDBOX_LEASE_CLEANUP_STATUS = {
    PENDING: 'pending',
    IN_PROGRESS: 'in_progress',
    COMPLETED: 'completed',
    FAILED: 'failed',
} as const;

export type SandboxLeaseCleanupStatus =
    (typeof SANDBOX_LEASE_CLEANUP_STATUS)[keyof typeof SANDBOX_LEASE_CLEANUP_STATUS];

/**
 * Mongoose schema for the sandbox_leases collection.
 *
 * Each document represents a coordination lease for a single PR (keyed by prKey).
 * The _id IS the prKey string — Mongo's natural uniqueness guarantee serves as the
 * upsert filter for the atomic acquire operation (see sandbox-lease.repository.ts).
 *
 * Do NOT use a MongoDB TTL index (expireAfterSeconds) — the reaper must call
 * Sandbox.kill() before deleting the doc so that orphaned E2B sandboxes are
 * cleaned up properly.
 */
@Schema({ collection: 'sandbox_leases', timestamps: false })
export class SandboxLeaseModel extends CoreDocument<string> {
    // prKey: "{orgId}:{repoId}:{prNumber}" — used as the document _id.
    // SECURITY: regex enforces that the first segment is a UUID (the
    // organizationId) so a malformed prKey can never reach Mongo. A doc
    // that fails this match throws on save, breaking the upsertAcquire
    // call instead of silently creating a poisoned lease.
    @Prop({
        type: String,
        required: true,
        match: PR_KEY_REGEX,
    })
    declare _id: string;

    @Prop({ type: String, required: false })
    sandboxId?: string; // E2B sandbox ID; null while state === 'CREATING'

    // Decomposed prKey fields — populated on insert via $setOnInsert. Stored
    // explicitly (not derived from _id) so dashboards, audit queries, and
    // log filters can read the doc without parsing the composite _id string.
    @Prop({ type: String, required: false, index: true })
    organizationId?: string;

    @Prop({ type: String, required: false })
    repositoryId?: string;

    /**
     * Base branch fetched into the sandbox at creation. Persisted so a joiner
     * reconnecting to a READY sandbox gets it back — the ref is on disk either
     * way, but without the name no tool can ask git for it.
     */
    @Prop({ type: String, required: false })
    baseBranch?: string;

    /**
     * Commit the local checkout was created from, when the creator asked for
     * one (a CLI review on an unpushed branch). A joiner asking for a commit
     * reuses a local checkout only when it matches this, so overlapping
     * reviews after a push never read the previous head.
     */
    @Prop({ type: String, required: false })
    checkoutSha?: string;

    /**
     * Digest of the unifiedDiff applied on top of the checkout, when the
     * creator asked for one. A joiner asking for the same commit with a
     * different (or no) diff must not read the patched directory.
     */
    @Prop({ type: String, required: false })
    diffDigest?: string;

    /**
     * The review user lost every root path before the repository arrived
     * (see SandboxInstance.privilegesDropped). Recorded at creation, where it
     * is known, so a consumer that reconnects later gets the same answer.
     */
    @Prop({ type: Boolean, required: false })
    privilegesDropped?: boolean;

    @Prop({ type: String, required: false })
    prNumber?: string;

    @Prop({ type: String, required: false })
    consumer?: string; // Last consumer label ('review' | 'conversation')

    /**
     * State enum. INVALIDATED is required to handle the mid-create invalidation
     * race (RESEARCH.md Pitfall 5): when a force-push/pr-close event fires while
     * acquire() is still in-flight (state = CREATING), invalidate() sets this to
     * INVALIDATED instead of deleting the doc. The create path checks for this
     * state after updateReady() and immediately kills the sandbox, preventing
     * orphaned E2B sandboxes with no Mongo lease document.
     */
    @Prop({
        type: String,
        required: true,
        enum: ['CREATING', 'READY', 'PAUSED', 'INVALIDATED'],
    })
    state: string;

    @Prop({ type: Number, required: true, default: 0 })
    leaseCount: number; // ref-count of active leases

    @Prop({ type: Date, required: true })
    createdAt: Date;

    @Prop({ type: Date, required: true })
    expiresAt: Date; // used by reaper TTL query

    /**
     * Idle-kill timestamp. When the last lease is released, the manager sets
     * this to `now + idleMs` (30s for review, 5min for conversation). The
     * idle-kill cron picks up docs where `killAt <= now` and kills the
     * sandbox + deletes the doc. Acquire clears this atomically when warm-
     * resume happens (any worker), so the value is multi-worker safe — no
     * in-memory state required.
     */
    @Prop({ type: Date, required: false })
    killAt?: Date;

    /**
     * Count of failed `Sandbox.kill` attempts by the reaper (timeout, upstream
     * error — never "already gone", which deletes immediately). The reaper
     * retains the doc for a retry on a real failure instead of orphaning the
     * E2B sandbox, but that must not retry forever during an outage — this
     * bounds it, see MAX_KILL_RETRIES in sandbox-lease-reaper.service.ts.
     */
    @Prop({ type: Number, required: false, default: 0 })
    killRetryCount?: number;

    @Prop({
        type: String,
        required: false,
        enum: Object.values(SANDBOX_LEASE_CLEANUP_STATUS),
    })
    cleanupStatus?: SandboxLeaseCleanupStatus;

    @Prop({ type: Number, required: false, default: 0 })
    cleanupAttempts?: number;

    @Prop({ type: Date, required: false })
    cleanupRetryAt?: Date;

    @Prop({ type: String, required: false })
    cleanupError?: string;

    /**
     * Timestamp when cleanup was claimed (set by claimCleanup).
     * Used by the reaper to detect stale in_progress claims left behind
     * by a crashed worker. After a timeout (e.g. 5 minutes), the reaper
     * resets the status to FAILED so the next tick can retry.
     */
    @Prop({ type: Date, required: false })
    cleanupStartedAt?: Date;
}

// Explicit type annotation: with the killAt field added the inferred type
// from SchemaFactory blows past TS's max serialized-type length (TS7056).
export const SandboxLeaseSchema: MongooseSchema<SandboxLeaseModel> =
    SchemaFactory.createForClass(SandboxLeaseModel);

// Reaper range scan: find all leases past their expiry regardless of state
SandboxLeaseSchema.index({ expiresAt: 1 });

// Invalidate-by-sandboxId when prKey is unknown (sparse: unused entries have no entry)
SandboxLeaseSchema.index({ sandboxId: 1 }, { sparse: true });

// Tenant scoping for dashboards / audit queries ("all leases of org X")
SandboxLeaseSchema.index({ organizationId: 1, repositoryId: 1 });

// Idle-kill cron query: find docs ready to be killed (killAt <= now AND
// sandboxId set). Sparse so docs without killAt aren't indexed.
SandboxLeaseSchema.index({ killAt: 1, sandboxId: 1 }, { sparse: true });
