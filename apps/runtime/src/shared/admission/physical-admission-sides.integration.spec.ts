import { randomUUID } from 'crypto';

import { Pool, type PoolClient } from 'pg';

import { PgHubStore } from '../../hub/hub-store';
import { isolatedDatabase } from '../../testing/isolated-database';
import { claimIdFor } from '../claim-id';
import type { InTransaction } from '../persistence/cell-directory';
import { PgHostPoolReader } from '../persistence/host-pools';
import { ensureRuntimeSchema } from '../persistence/runtime-schema';
import type { PhysicalAdmissionRequest } from './admission-contract';
import { PgPhysicalAdmissionDirectory } from './physical-admission-directory';

// docs/runtime/host-providers.md §4.4: a Run whose pair does not fit one host of its perRun pool is reserved one side
// at a time on the durable admission path too, each side on the host bound to it. Opt-in: RUNTIME_IT_DATABASE_URL.
const database = isolatedDatabase(process.env.RUNTIME_IT_DATABASE_URL ?? '', 'admission_sides');
const skip = !database.url || process.env.SKIP_INTEGRATION === 'true';

const PERRUN = 'agent37-perrun';
const MEDIUM = { memoryMb: 8192, cpus: 4 };
const HOST = { memoryMb: 15_360, cpus: 8 };

(skip ? describe.skip : describe)('durable admission of a Run whose pair does not fit one host (real Postgres)', () => {
    let pool: Pool;
    beforeAll(async () => {
        await database.create();
        pool = new Pool({ connectionString: database.url, max: 4 });
        await ensureRuntimeSchema(pool);
    });
    afterAll(async () => {
        await pool?.end();
        await database.drop();
    });

    const savepoint =
        (db: PoolClient): InTransaction =>
        async (fn) => {
            await db.query('SAVEPOINT reserve');
            try {
                const out = await fn(db);
                await db.query('RELEASE SAVEPOINT reserve');
                return out;
            } catch (err) {
                await db.query('ROLLBACK TO SAVEPOINT reserve');
                throw err;
            }
        };
    const isolated = async (hostClass: { memoryMb: number; cpus: number } | null, fn: (db: PoolClient, s: PgHubStore, org: string) => Promise<void>) => {
        const db = await pool.connect();
        try {
            await db.query('BEGIN');
            await db.query(`UPDATE runtime.runtime_cell_sessions SET disconnected_at = now() WHERE disconnected_at IS NULL`);
            const org = `org-${randomUUID()}`;
            await db.query(
                `INSERT INTO runtime.runtime_host_pools (pool_id, scope, provider, lifecycle, weight, spec, status) VALUES ($1, 'kodus', 'agent37', 'perRun', 100, $2, $3)`,
                [PERRUN, JSON.stringify({ admission: { allowOrgs: [org] }, labels: { isolation: 'microvm' } }), JSON.stringify({ scalable: true, ...(hostClass ? { hostClass } : {}) })],
            );
            await fn(db, new PgHubStore(db), org);
        } finally {
            await db.query('ROLLBACK');
            db.release();
        }
    };
    const host = async (db: PoolClient, s: PgHubStore, boundKey: string) => {
        const cellId = `it-cell-${randomUUID()}`;
        await db.query(
            `INSERT INTO runtime.runtime_cells (cell_id, organization_id, owner, topology, certificate_serial, pool_id, bound_key, host_id) VALUES ($1, NULL, 'kodus', 'fleet', 'ff', $2, $3, $4)`,
            [cellId, PERRUN, boundKey, `host-${randomUUID()}`],
        );
        await s.upsertSession({ cellId, replicaId: 'r', replicaUrl: `u-${cellId}`, owner: 'kodus', driver: 'fake', sessionEpoch: randomUUID(), maxClaimSize: { memoryMb: 12_288, cpus: 6 } });
        await s.heartbeat(cellId, 'r', 4);
        return cellId;
    };
    const directory = (db: PoolClient) => new PgPhysicalAdmissionDirectory(db, { inTransaction: savepoint(db), sharedClaimCap: 100, pools: new PgHostPoolReader(db, { cacheMs: 0 }) });
    const pair = (org: string, key: string, size = MEDIUM): PhysicalAdmissionRequest => ({
        organizationId: org,
        kind: 'run',
        key,
        generation: 1,
        ticketOwnerToken: randomUUID(),
        executionId: randomUUID(),
        deadlineAt: new Date(Date.now() + 120_000).toISOString(),
        members: (['base', 'pr'] as const).map((side) => ({ side, idempotencyKey: `${key}:${side}:1` })),
        size,
    });
    const sideOf = (r: PhysicalAdmissionRequest, side: 'base' | 'pr'): PhysicalAdmissionRequest => ({ ...r, members: r.members.filter((m) => m.side === side) });
    const freeSlots = async (db: PoolClient, id: string) => (await db.query('SELECT free_slots FROM runtime.runtime_cell_sessions WHERE cell_id = $1', [id])).rows[0].free_slots;
    const demand = async (db: PoolClient) => (await db.query(`SELECT bound_key FROM runtime.runtime_pool_demand ORDER BY bound_key`)).rows.map((r) => r.bound_key);

    // Behavior (2026-12-16): the size is one VM per side, so every Run on a perRun pool splits, whatever its size or host class.
    it('splits every Run on a perRun pool, whatever its size or the host class', () =>
        isolated(HOST, async (db, _s, org) => {
            expect(await directory(db).splitsSides(pair(org, 'r-1'))).toBe(true);
            expect(await directory(db).splitsSides(pair(org, 'r-2', { memoryMb: 4096, cpus: 2 }))).toBe(true);
            expect(await directory(db).splitsSides({ ...pair(org, 'r-3'), size: undefined })).toBe(true);
        }).then(() =>
            isolated(null, async (db, _s, org) => {
                expect(await directory(db).splitsSides(pair(org, 'r-4'))).toBe(true);
            }),
        ));

    // Behavior: each side waits for its own host (a retryable wait, never a refusal for good), and both hosts are demanded.
    it('each side waits for the host bound to it and records its own demand; the pair as one request is never placed', () =>
        isolated(HOST, async (db, s, org) => {
            const req = pair(org, 'r-5');
            const bystander = await host(db, s, `run:${org}/r-5`);
            const other = await host(db, s, `run:${org}/other/base`);
            const d = directory(db);
            expect(await d.reserve(sideOf(req, 'base'))).toEqual({ status: 'refused', reason: 'no_capacity', retryable: true });
            expect(await d.reserve(sideOf(req, 'pr'))).toEqual({ status: 'refused', reason: 'no_capacity', retryable: true });
            expect(await demand(db)).toEqual([`run:${org}/r-5/base`, `run:${org}/r-5/pr`]);
            // Never the Run's whole-Run host, nor another Run's.
            expect(await freeSlots(db, bystander)).toBe(4);
            expect(await freeSlots(db, other)).toBe(4);
            // The pair as one request would sit on one host: placement refuses to do that for a pair that does not fit.
            expect(await d.reserve(req)).toEqual({ status: 'refused', reason: 'unavailable', retryable: true });
            expect(await freeSlots(db, bystander)).toBe(4);
        }));

    // Dev stack 2026-12-17: the fleet failed a side's demand account_too_small and the durable path said only `unavailable`.
    it("a side whose host the fleet gave up is refused for good with the fleet's reason", () =>
        isolated(HOST, async (db, _s, org) => {
            const req = pair(org, 'r-8');
            const d = directory(db);
            expect(await d.reserve(sideOf(req, 'base'))).toMatchObject({ status: 'refused', reason: 'no_capacity' });
            await db.query(`UPDATE runtime.runtime_pool_demand SET failed_at = now(), failure = 'account_too_small' WHERE bound_key = $1`, [`run:${org}/r-8/base`]);
            expect(await d.reserve(sideOf(req, 'base'))).toEqual({ status: 'refused', reason: 'host:account_too_small', retryable: false });
        }));

    // Behavior: once each host registered, a side lands on its own host, takes one slot, and both sides are in one pool.
    it('a side lands on its own host and takes one slot there; both hosts are in the same pool', () =>
        isolated(HOST, async (db, s, org) => {
            const req = pair(org, 'r-6');
            const baseHost = await host(db, s, `run:${org}/r-6/base`);
            const d = directory(db);
            expect(await d.reserve(sideOf(req, 'base'))).toMatchObject({ status: 'located', cell: { cellId: baseHost } });
            expect(await d.reserve(sideOf(req, 'pr'))).toMatchObject({ status: 'refused', reason: 'no_capacity' });
            const prHost = await host(db, s, `run:${org}/r-6/pr`);
            expect(await d.reserve(sideOf(req, 'pr'))).toMatchObject({ status: 'located', cell: { cellId: prHost } });
            expect(await freeSlots(db, baseHost)).toBe(3);
            expect(await freeSlots(db, prHost)).toBe(3);
            const pools = (await db.query(`SELECT DISTINCT pool_id FROM runtime.runtime_cells WHERE cell_id = ANY($1)`, [[baseHost, prHost]])).rows;
            expect(pools).toEqual([{ pool_id: PERRUN }]);
            // A retry finds the same reservation, never a second debit.
            expect(await d.reserve(sideOf(req, 'base'))).toMatchObject({ status: 'located', cell: { cellId: baseHost } });
            expect(await freeSlots(db, baseHost)).toBe(3);
            const held = (await db.query(`SELECT claim_id, cell_id FROM runtime.runtime_cell_reservations WHERE org_id = $1 ORDER BY claim_id`, [org])).rows;
            expect(held).toEqual(
                [
                    { claim_id: claimIdFor(org, 'r-6:base:1'), cell_id: baseHost },
                    { claim_id: claimIdFor(org, 'r-6:pr:1'), cell_id: prHost },
                ].sort((a, b) => a.claim_id.localeCompare(b.claim_id)),
            );
        }));

    // Behavior (2026-12-16): two sides never share a VM. The pair as one request is never placed on a perRun pool, even on
    // a host bound to the whole Run; each side goes to its own host, which on its own host is granted whatever its size.
    it('never places the pair as one request on a perRun pool, and places a side above the cell grant on its own host', () =>
        isolated(HOST, async (db, s, org) => {
            const req = pair(org, 'r-7', { memoryMb: 32_768, cpus: 4 });
            await host(db, s, `run:${org}/r-7`);
            const d = directory(db);
            expect(await d.reserve(req)).toEqual({ status: 'refused', reason: 'unavailable', retryable: true });
            // The host grants 12288 MB; the side asks 32768 MB (a large preset) and is still placed on its own host.
            const baseHost = await host(db, s, `run:${org}/r-7/base`);
            expect(await d.reserve(sideOf(req, 'base'))).toMatchObject({ status: 'located', cell: { cellId: baseHost } });
        }));
});
