import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { isGraphJobLeaseKey } from '../../domain/contracts/sandbox-lease-manager.contract';

import { SANDBOX_LEASE_CLEANUP_STATUS } from './schemas/sandbox-lease.model';
import { SandboxLeaseModel } from './schemas/sandbox-lease.model';

/**
 * Decompose a prKey ("{orgId}:{repoId}:{prNumber}") into its parts.
 *
 * SECURITY: only accepts the canonical shape — a UUID organizationId in
 * segment 0 is required. Anything else throws so a bad prKey can't taint
 * the lease doc with the wrong organizationId. Caller is expected to have
 * already validated via assertValidPrKey() in the lease manager.
 */
const ORG_UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function decomposePrKey(prKey: string): {
    organizationId: string;
    repositoryId: string;
    prNumber?: string;
} {
    const parts = prKey.split(':');
    if (parts.length < 3 || parts.length > 4) {
        throw new Error(
            `decomposePrKey: invalid shape, expected 3 or 4 segments, got ${parts.length}`,
        );
    }
    // Accept the literal `'trial'` for public-demo / anonymous flows
    // (mirrors the relaxation in assertValidPrKey on the contract).
    if (parts[0] !== 'trial' && !ORG_UUID_RE.test(parts[0])) {
        throw new Error(
            `decomposePrKey: first segment must be a UUID organizationId or 'trial'`,
        );
    }
    // PR mode shape: <orgId>:<repoId>:<prNumber>
    if (parts.length === 3) {
        return {
            organizationId: parts[0],
            repositoryId: parts[1],
            prNumber: parts[2],
        };
    }
    // CLI mode shape: <orgId>:<repoId>:cli:<branch>
    return {
        organizationId: parts[0],
        repositoryId: parts[1],
    };
}

/**
 * The states a joiner may extend: a sandbox that is up, or being created.
 * An INVALIDATED lease keeps its expiry.
 */
const EXTENDABLE_LEASE_STATES = ['READY', 'CREATING'];
/**
 * No join pushes a lease still CREATING past this long after it was created,
 * so one stuck there (its worker died) is still reaped, however often it is
 * joined. Above the longest lease asked for (an Ultra run's, 80 min).
 */
export const MAX_LEASE_LIFETIME_MS = 90 * 60 * 1000;

@Injectable()
export class SandboxLeaseRepository {
    constructor(
        @InjectModel(SandboxLeaseModel.name)
        private readonly leaseModel: Model<SandboxLeaseModel>,
    ) {}

    /**
     * Atomically acquire (or join) a lease for the given prKey.
     *
     * Single findOneAndUpdate with BOTH operators in one update document:
     *   - $setOnInsert: sets initial state/timestamps on the INSERT path only
     *   - $inc: { leaseCount: 1 } increments the counter on BOTH insert and update paths
     *
     * On INSERT:  MongoDB applies $setOnInsert (state='CREATING', dates) and $inc
     *             (leaseCount 0→1). Returned doc has leaseCount === 1.
     * On UPDATE:  $setOnInsert is a no-op; $inc bumps leaseCount to N+1.
     *
     * Caller identifies itself as creator when doc.leaseCount === 1.
     * Caller must poll when doc.leaseCount > 1 and doc.state === 'CREATING'.
     *
     * CRITICAL: Do NOT split into find + update — atomicity required (Pitfall 2).
     * Do NOT add a separate incrementLease() — this method handles both paths.
     */
    async upsertAcquire(
        prKey: string,
        leaseTtlMs: number,
        consumer?: string,
    ): Promise<SandboxLeaseModel> {
        const now = new Date();
        const expiresAt = new Date(now.getTime() + leaseTtlMs);
        const decomposed = decomposePrKey(prKey);

        const doc = await this.leaseModel.findOneAndUpdate(
            { _id: prKey },
            {
                $setOnInsert: {
                    state: 'CREATING',
                    createdAt: now,
                    expiresAt,
                    ...decomposed,
                },
                // Track the most recent consumer label so it's queryable in
                // Mongo without parsing logs. Updated on every acquire (both
                // insert and update paths).
                $set: consumer ? { consumer } : {},
                $inc: { leaseCount: 1 },
            },
            { upsert: true, returnDocument: 'after' },
        );

        // A graph checkout belongs to a single job. A delivery rejoining a crashed
        // holder must not extend that holder's original cleanup deadline.
        if (isGraphJobLeaseKey(prKey)) return doc;

        // A joiner that needs longer (an Ultra review's Kody Rules on the
        // PR's lease) pushes the expiry out; the reaper kills by this date, in
        // use or not. A lease still CREATING goes no further than
        // MAX_LEASE_LIFETIME_MS after it was created, so one stuck there is
        // still reaped.
        const target = new Date(
            doc.state === 'CREATING'
                ? Math.min(
                      expiresAt.getTime(),
                      new Date(doc.createdAt).getTime() + MAX_LEASE_LIFETIME_MS,
                  )
                : expiresAt.getTime(),
        );
        if (
            EXTENDABLE_LEASE_STATES.includes(doc.state) &&
            doc.expiresAt < target
        ) {
            const extended = await this.leaseModel.findOneAndUpdate(
                {
                    _id: prKey,
                    state: { $in: EXTENDABLE_LEASE_STATES },
                    expiresAt: { $lt: target },
                },
                { $set: { expiresAt: target } },
                { returnDocument: 'after' },
            );
            if (extended) return extended;
        }

        return doc;
    }

    /**
     * Atomically decrement leaseCount by 1. Returns the updated document
     * (which may have leaseCount === 0 after the decrement).
     *
     * With `sandboxId`, only the lease on that sandbox is decremented. A
     * holder's lease can be retired and a new one created for the same prKey
     * (a joiner whose connect failed, the TTL reaper, a PR closed and
     * reopened); the old holder's release must then find nothing, not take
     * the new holder's count to 0 (#2628).
     */
    async decrementLease(
        prKey: string,
        sandboxId?: string,
    ): Promise<SandboxLeaseModel | null> {
        return this.leaseModel.findOneAndUpdate(
            sandboxId === undefined
                ? { _id: prKey }
                : { _id: prKey, sandboxId },
            { $inc: { leaseCount: -1 } },
            { returnDocument: 'after' },
        );
    }

    /**
     * Transition a CREATING lease to READY and record the sandboxId.
     * Only updates if the document is still in CREATING state to prevent
     * overwriting a concurrent INVALIDATED state change.
     */
    async updateReady(
        prKey: string,
        sandboxId: string,
        baseBranch?: string,
        privilegesDropped?: boolean,
        checkoutSha?: string,
        diffDigest?: string,
    ): Promise<void> {
        await this.leaseModel.updateOne(
            { _id: prKey, state: 'CREATING' },
            {
                $set: {
                    state: 'READY',
                    sandboxId,
                    ...(baseBranch ? { baseBranch } : {}),
                    privilegesDropped: privilegesDropped === true,
                    ...(checkoutSha ? { checkoutSha } : {}),
                    ...(diffDigest ? { diffDigest } : {}),
                },
            },
        );
    }

    /**
     * Mark a CREATING or READY lease as INVALIDATED.
     *
     * CREATING: mid-create race handling — the create path detects this
     * after completing and kills the sandbox.
     * READY: called by invalidate() when a local READY lease has active
     * consumers (leaseCount > 0). The state change prevents new acquires
     * from attaching to the stale sandbox.
     */
    async markInvalidated(prKey: string): Promise<void> {
        await this.leaseModel.updateOne(
            { _id: prKey, state: { $in: ['CREATING', 'READY'] } },
            { $set: { state: 'INVALIDATED' } },
        );
    }

    /**
     * Find a lease document by its prKey (_id).
     */
    async findByPrKey(prKey: string): Promise<SandboxLeaseModel | null> {
        return this.leaseModel.findOne({ _id: prKey });
    }

    /**
     * Find all leases past their expiry date. Used by the reaper regardless
     * of leaseCount — crashed-worker leases stay at leaseCount > 0 forever.
     *
     * Read-only: projection keeps the response narrow and `.lean()` skips
     * Mongoose hydration since the reaper only reads the values, never
     * mutates the docs.
     */
    async findExpired(
        now: Date,
    ): Promise<
        Pick<
            SandboxLeaseModel,
            '_id' | 'sandboxId' | 'state' | 'killRetryCount' | 'organizationId'
        >[]
    > {
        return this.leaseModel
            .find({ expiresAt: { $lt: now } })
            .select('_id sandboxId state killRetryCount organizationId')
            .lean();
    }

    /**
     * Delete a lease document by prKey. Called by invalidate() after soft-drain
     * and by the reaper after killing the E2B sandbox.
     */
    async delete(prKey: string): Promise<void> {
        await this.leaseModel.deleteOne({ _id: prKey });
    }

    /**
     * Detach a sandbox from its prKey without losing track of it.
     *
     * Sandboxes are created with `onTimeout: 'pause'`, so an E2B timeout only
     * pauses them — the only thing that ever kills one is the reaper crons,
     * and they only see sandboxes that still have a lease doc. Deleting the
     * lease outright therefore leaves a paused orphan forever.
     *
     * Deletes the prKey lease first (so no acquire can join the sandbox after
     * this point), then writes a retired doc (`<org>:retired:<sandboxId>`,
     * never matched by acquire) carrying `killAt`. `killIdleSandboxes` kills
     * the sandbox at `killAt` and removes the retired doc, retrying on real
     * failures; the TTL reaper backs it up via `expiresAt`, and the orphan
     * sweep covers a crash between the two writes.
     *
     * `killAt` comes from the leaseCount the deleted doc had — read in the
     * same atomic delete, so a joiner that attached just before still counts:
     * `busyKillAt` while someone else still holds the sandbox, `idleKillAt`
     * otherwise. `ownHolds` discounts the caller's own hold.
     */
    async retire(
        prKey: string,
        sandboxId: string,
        opts: { idleKillAt: Date; busyKillAt: Date; ownHolds?: number },
    ): Promise<string> {
        const detached = await this.leaseModel
            .findOneAndDelete({ _id: prKey, sandboxId })
            .select('leaseCount')
            .lean();
        const otherHolders = (detached?.leaseCount ?? 0) - (opts.ownHolds ?? 0);
        const killAt = otherHolders > 0 ? opts.busyKillAt : opts.idleKillAt;

        const orgSegment = prKey.split(':')[0];
        const retiredId = `${orgSegment}:retired:${sandboxId}`;
        await this.leaseModel.updateOne(
            { _id: retiredId },
            {
                $setOnInsert: {
                    sandboxId,
                    state: 'READY',
                    leaseCount: 0,
                    createdAt: new Date(),
                    expiresAt: killAt,
                    killAt,
                    organizationId: orgSegment,
                },
            },
            { upsert: true },
        );
        return retiredId;
    }

    /**
     * Take an idle lease off its prKey before the idle-kill cron kills its
     * sandbox. findReadyToKill is a read: a holder can join between it and
     * the kill. The delete only matches while nobody holds the lease and its
     * killAt has passed, so a joiner either got in first (the lease stays,
     * nothing is killed) or arrives after it and creates a new sandbox. The
     * kill then runs against a retired doc (as in retire()), which no acquire
     * matches, and which keeps the sandbox tracked if the kill fails.
     *
     * Returns the id of the doc the kill goes on, or null when a holder
     * joined. A retired doc is returned as is.
     */
    async detachIdle(
        leaseId: string,
        sandboxId: string,
        now: Date,
    ): Promise<string | null> {
        if (leaseId.split(':')[1] === 'retired') return leaseId;

        const detached = await this.leaseModel
            .findOneAndDelete({
                _id: leaseId,
                sandboxId,
                killAt: { $lte: now },
                leaseCount: { $not: { $gt: 0 } },
            })
            .select('killRetryCount')
            .lean();
        if (!detached) return null;

        const orgSegment = leaseId.split(':')[0];
        const retiredId = `${orgSegment}:retired:${sandboxId}`;
        await this.leaseModel.updateOne(
            { _id: retiredId },
            {
                $setOnInsert: {
                    sandboxId,
                    state: 'READY',
                    leaseCount: 0,
                    createdAt: now,
                    expiresAt: now,
                    killAt: now,
                    organizationId: orgSegment,
                    killRetryCount: detached.killRetryCount ?? 0,
                },
            },
            { upsert: true },
        );
        return retiredId;
    }

    /**
     * Which of these sandbox ids still have a lease doc (active or retired).
     * The orphan sweep kills only the ids NOT in this set.
     */
    async findSandboxIdsWithLease(sandboxIds: string[]): Promise<Set<string>> {
        if (sandboxIds.length === 0) return new Set();
        const docs = await this.leaseModel
            .find({ sandboxId: { $in: sandboxIds } })
            .select('sandboxId')
            .lean();
        return new Set(docs.map((d) => d.sandboxId));
    }

    /**
     * Atomically set the `killAt` timestamp on a lease document. Used by
     * release() to schedule an idle-kill that any worker (in a multi-worker
     * deployment) can pick up via findReadyToKill().
     *
     * Only sets killAt when the lease has a real sandboxId — there's no
     * point scheduling a kill for a NullSandbox or a CREATING-only lease —
     * and only while nobody holds it. A release reads leaseCount 0 and writes
     * killAt in two steps; a holder that joins in between has already cleared
     * killAt, and this write must not land after it (#2628).
     *
     * Returns whether the kill was scheduled.
     */
    async setKillAt(prKey: string, killAt: Date): Promise<boolean> {
        const result = await this.leaseModel.updateOne(
            {
                _id: prKey,
                sandboxId: { $exists: true, $ne: '' },
                leaseCount: { $not: { $gt: 0 } },
            },
            { $set: { killAt } },
        );
        return result.matchedCount === 1;
    }

    /**
     * Atomically clear `killAt`. Called by acquire() when a new caller
     * joins before the idle window expires — keeps the warm sandbox alive
     * even if the worker that scheduled the kill is a different process.
     */
    async clearKillAt(prKey: string): Promise<void> {
        await this.leaseModel.updateOne(
            { _id: prKey },
            { $unset: { killAt: '' } },
        );
    }

    /**
     * Find unheld leases whose idle-kill timestamp has elapsed. Drives the
     * `killIdleSandboxes` cron — runs against the sparse compound index
     * `{ killAt: 1, sandboxId: 1 }` so it only scans docs that are actually
     * waiting to be killed.
     *
     * Read-only: projection + `.lean()` since the cron only reads the
     * values to issue the kill, never writes back through the Mongoose doc.
     */
    async findReadyToKill(
        now: Date,
    ): Promise<
        Pick<
            SandboxLeaseModel,
            '_id' | 'sandboxId' | 'killAt' | 'killRetryCount' | 'organizationId'
        >[]
    > {
        return this.leaseModel
            .find({
                killAt: { $lte: now },
                sandboxId: { $exists: true, $ne: '' },
                // A held sandbox is never idle, whatever killAt says.
                leaseCount: { $not: { $gt: 0 } },
            })
            .select('_id sandboxId killAt killRetryCount organizationId')
            .lean();
    }

    /**
     * Atomically increment the reaper's kill-retry counter after a real
     * `Sandbox.kill` failure (never on "already gone" — that deletes the
     * doc immediately). Bounds the reaper's infinite-retry window (see
     * MAX_KILL_RETRIES in sandbox-lease-reaper.service.ts).
     */
    async bumpKillRetry(prKey: string): Promise<void> {
        await this.leaseModel.updateOne(
            { _id: prKey },
            { $inc: { killRetryCount: 1 } },
        );
    }

    /**
     * Atomically claim a local cleanup. Returns the doc only when prKey and
     * sandboxId match and cleanup is not already in_progress or completed.
     *
     * @param requireLeaseCountZero When true, also requires leaseCount <= 0.
     *   Used by release/invalidate to prevent deleting a local sandbox
     *   directory while a concurrent acquire has re-incremented the lease
     *   count (race between decrementLease and claimCleanup). The reaper
     *   path passes false (default) because it force-reclaims regardless
     *   of active leases (expired TTL = all leases are dead).
     */
    async claimCleanup(
        prKey: string,
        expectedSandboxId: string,
        requireLeaseCountZero = false,
        killAt?: Date,
    ): Promise<SandboxLeaseModel | null> {
        const filter: Record<string, unknown> = {
            _id: prKey,
            sandboxId: expectedSandboxId,
            cleanupStatus: {
                $nin: [
                    SANDBOX_LEASE_CLEANUP_STATUS.IN_PROGRESS,
                    SANDBOX_LEASE_CLEANUP_STATUS.COMPLETED,
                ],
            },
        };
        if (requireLeaseCountZero) {
            filter.leaseCount = { $lte: 0 };
        }
        return this.leaseModel
            .findOneAndUpdate(
                filter,
                {
                    $set: {
                        cleanupStatus: SANDBOX_LEASE_CLEANUP_STATUS.IN_PROGRESS,
                        cleanupRetryAt: null,
                        cleanupStartedAt: new Date(),
                        // Written with the claim, so a crash between the two
                        // cannot strand a claimed lease with no killAt (the
                        // idle-kill cron only reads killAt).
                        ...(killAt ? { killAt } : {}),
                    },
                    $inc: { cleanupAttempts: 1 },
                },
                { returnDocument: 'after' },
            )
            .exec();
    }

    /**
     * Complete a local cleanup by deleting the lease doc.
     * Only deletes when prKey, sandboxId, and cleanupStatus=IN_PROGRESS match.
     */
    async completeCleanup(
        prKey: string,
        expectedSandboxId: string,
    ): Promise<boolean> {
        const result = await this.leaseModel
            .deleteOne({
                _id: prKey,
                sandboxId: expectedSandboxId,
                cleanupStatus: SANDBOX_LEASE_CLEANUP_STATUS.IN_PROGRESS,
            })
            .exec();
        return result.deletedCount === 1;
    }

    /**
     * Mark a local cleanup as failed. Sets a retry marker.
     * Only updates when prKey, sandboxId, and cleanupStatus=IN_PROGRESS match.
     */
    async failCleanup(
        prKey: string,
        expectedSandboxId: string,
        error: string,
    ): Promise<boolean> {
        const result = await this.leaseModel
            .updateOne(
                {
                    _id: prKey,
                    sandboxId: expectedSandboxId,
                    cleanupStatus: SANDBOX_LEASE_CLEANUP_STATUS.IN_PROGRESS,
                },
                {
                    $set: {
                        cleanupStatus: SANDBOX_LEASE_CLEANUP_STATUS.FAILED,
                        cleanupRetryAt: new Date(Date.now() + 60_000),
                        cleanupError: error.slice(0, 500),
                    },
                },
            )
            .exec();
        return result.modifiedCount === 1;
    }

    /**
     * Reset stale in_progress cleanup claims left behind by a crashed worker.
     * When a worker crashes after claiming cleanup (cleanupStatus=IN_PROGRESS)
     * but before completing it, the lease gets stuck forever — claimCleanup
     * rejects IN_PROGRESS docs. This method detects stale claims by checking
     * cleanupStartedAt against a threshold (typically 5 minutes) and resets
     * them to FAILED so the reaper can retry on the next tick.
     */
    async resetStaleCleanup(
        prKey: string,
        staleThreshold: Date,
    ): Promise<void> {
        await this.leaseModel
            .updateOne(
                {
                    _id: prKey,
                    cleanupStatus: SANDBOX_LEASE_CLEANUP_STATUS.IN_PROGRESS,
                    cleanupStartedAt: { $lt: staleThreshold },
                },
                {
                    $set: {
                        cleanupStatus: SANDBOX_LEASE_CLEANUP_STATUS.FAILED,
                        cleanupError:
                            'Worker crash recovery — stale in_progress reset',
                    },
                },
            )
            .exec();
    }
}
