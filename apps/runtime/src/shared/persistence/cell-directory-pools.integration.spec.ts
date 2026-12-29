import { randomUUID } from 'crypto';

import { Pool, type PoolClient } from 'pg';

import { boundKeyOfSetup } from '@libs/runtime/placement/candidate-pools';

import { PgHubStore } from '../../hub/hub-store';
import { isolatedDatabase } from '../../testing/isolated-database';
import { PgPhysicalAdmissionDirectory } from '../admission/physical-admission-directory';
import type { PhysicalAdmissionRequest } from '../admission/admission-contract';
import { claimIdFor } from '../claim-id';
import { type CellLocation, type CellRefusal, type InTransaction, PgCellDirectory, reserveCellRow } from './cell-directory';
import { PgHostPoolReader } from './host-pools';
import { ensureRuntimeSchema } from './runtime-schema';

// docs/runtime/host-providers.md §4.4 and §6: placement by pool, through both placement paths.
// Opt-in: RUNTIME_IT_DATABASE_URL (locally postgres://runtime:runtime@localhost:5442/kodus_runtime_it).
const database = isolatedDatabase(process.env.RUNTIME_IT_DATABASE_URL ?? '', 'directory_pools');
const url = database.url;
const skip = !url || process.env.SKIP_INTEGRATION === 'true';

const PERRUN = 'agent37-eu-perrun';

(skip ? describe.skip : describe)('placement by pool (real Postgres)', () => {
    let pool: Pool;

    beforeAll(async () => {
        await database.create();
        pool = new Pool({ connectionString: url, max: 4 });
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

    /** Each case in a transaction rolled back after it, with every other connected cell disconnected. */
    const isolated = async (fn: (db: PoolClient, s: PgHubStore) => Promise<void>) => {
        const db = await pool.connect();
        try {
            await db.query('BEGIN');
            await db.query(`UPDATE runtime.runtime_cell_sessions SET disconnected_at = now() WHERE disconnected_at IS NULL`);
            await fn(db, new PgHubStore(db));
        } finally {
            await db.query('ROLLBACK');
            db.release();
        }
    };

    const perRunPool = (db: PoolClient, allowOrgs: string[]) =>
        db.query(
            `INSERT INTO runtime.runtime_host_pools (pool_id, scope, provider, lifecycle, weight, spec, status) VALUES ($1, 'kodus', 'agent37', 'perRun', 100, $2, '{"scalable": true}')`,
            [PERRUN, JSON.stringify({ admission: { allowOrgs }, labels: { isolation: 'microvm' } })],
        );

    /** A connected cell; a row first when it has a pool, host or binding of its own (what registration writes). */
    const connect = async (db: PoolClient, s: PgHubStore, row: { owner?: 'kodus' | 'customer'; orgId?: string; poolId?: string; boundKey?: string; hostId?: string; slots?: number; epoch?: boolean; maxClaimSize?: { memoryMb: number; cpus: number } } = {}) => {
        const cellId = `it-cell-${randomUUID()}`;
        const owner = row.owner ?? 'kodus';
        if (row.poolId || row.boundKey) {
            await db.query(
                `INSERT INTO runtime.runtime_cells (cell_id, organization_id, owner, topology, certificate_serial, pool_id, bound_key, host_id) VALUES ($1, $2, $3, 'fleet', 'ff', $4, $5, $6)`,
                [cellId, row.orgId ?? null, owner, row.poolId ?? null, row.boundKey ?? null, row.boundKey ? (row.hostId ?? `host-${randomUUID()}`) : null],
            );
        }
        await s.upsertSession({ cellId, replicaId: 'r', replicaUrl: `u-${cellId}`, owner, ...(row.orgId ? { orgId: row.orgId } : {}), driver: 'fake', ...(row.epoch ? { sessionEpoch: randomUUID() } : {}), ...(row.maxClaimSize ? { maxClaimSize: row.maxClaimSize } : {}) });
        await s.heartbeat(cellId, 'r', row.slots ?? 4);
        return cellId;
    };
    const cellOf = (r: CellLocation | CellRefusal | null) => (r && 'cellId' in r ? r.cellId : r);
    const directory = (db: PoolClient) => new PgCellDirectory(db, { sharedClaimCap: 100, inTransaction: savepoint(db), pools: new PgHostPoolReader(db, { cacheMs: 0 }) });
    const freeSlots = async (db: PoolClient, id: string) => (await db.query('SELECT free_slots FROM runtime.runtime_cell_sessions WHERE cell_id = $1', [id])).rows[0].free_slots;

    it('a cordoned cell takes no new claim, with no pools configured, and its free slots stay untouched', () =>
        isolated(async (db, s) => {
            const org = `org-${randomUUID()}`;
            const cordoned = await connect(db, s, { slots: 9 });
            const open = await connect(db, s, { slots: 1 });
            await db.query('UPDATE runtime.runtime_cell_sessions SET cordoned_at = now() WHERE cell_id = $1', [cordoned]);
            const cells = new PgCellDirectory(db, { sharedClaimCap: 100, inTransaction: savepoint(db) });
            expect(cellOf(await cells.reserveCell(org))).toBe(open);
            expect(await cells.reserveCell(org)).toMatchObject({ refused: 'no_capacity' });
            expect(await freeSlots(db, cordoned)).toBe(9);
            expect(await reserveCellRow(db, org)).toMatchObject({ cell_id: open });
        }));

    it("a Run of an admitted org waits for its own host on the perRun pool, records the demand once, and never takes the static cell or another Run's host", () =>
        isolated(async (db, s) => {
            const org = `org-${randomUUID()}`;
            await perRunPool(db, [org]);
            const fallback = await connect(db, s, { slots: 9 });
            const otherRun = await connect(db, s, { poolId: PERRUN, boundKey: `run:${org}/other` });
            const cells = directory(db);
            const want = { claimId: claimIdFor(org, 'r-1:base:1'), consumer: 'runtime', runId: 'r-1', environmentId: 'env-1' } as const;

            expect(await cells.reserveCell(org, want)).toEqual({ refused: 'no_capacity', pool: PERRUN, hostStarting: true });
            expect(await cells.reserveCell(org, want)).toEqual({ refused: 'no_capacity', pool: PERRUN, hostStarting: true });
            const demand = (await db.query(`SELECT pool_id, bound_key, organization_id, environment_id, run_id, expires_at > now() AS live FROM runtime.runtime_pool_demand`)).rows;
            expect(demand).toEqual([{ pool_id: PERRUN, bound_key: `run:${org}/r-1`, organization_id: org, environment_id: 'env-1', run_id: 'r-1', live: true }]);
            expect(await freeSlots(db, fallback)).toBe(9);
            expect(await freeSlots(db, otherRun)).toBe(4);
        }));

    it("a preview waits for a host of its own on the perRun pool, records the demand once, and lands on it, never on a Run's host", () =>
        isolated(async (db, s) => {
            const org = `org-${randomUUID()}`;
            await perRunPool(db, [org]);
            const runHost = await connect(db, s, { poolId: PERRUN, boundKey: `run:${org}/r-1` });
            const cells = directory(db);
            const want = { claimId: claimIdFor(org, 'preview:prv_aaaaaaaaaaaaaaaaaaaaaaaaaa:1'), consumer: 'preview', environmentId: 'env-1', previewStart: { previewId: 'prv_aaaaaaaaaaaaaaaaaaaaaaaaaa', start: 1 } } as const;

            expect(await cells.reserveCell(org, want)).toEqual({ refused: 'no_capacity', pool: PERRUN, hostStarting: true });
            expect(await cells.reserveCell(org, want)).toEqual({ refused: 'no_capacity', pool: PERRUN, hostStarting: true });
            const boundKey = `run:${org}/prv_aaaaaaaaaaaaaaaaaaaaaaaaaa.1`;
            const demand = (await db.query(`SELECT pool_id, bound_key, organization_id, environment_id, expires_at > now() AS live FROM runtime.runtime_pool_demand`)).rows;
            expect(demand).toEqual([{ pool_id: PERRUN, bound_key: boundKey, organization_id: org, environment_id: 'env-1', live: true }]);
            const own = await connect(db, s, { poolId: PERRUN, boundKey });
            // The Run's claim never takes the preview's host, nor the preview the Run's.
            expect(cellOf(await cells.reserveCell(org, { claimId: claimIdFor(org, 'r-1:base:1'), consumer: 'runtime', runId: 'r-1' }))).toBe(runHost);
            expect(cellOf(await cells.reserveCell(org, want))).toBe(own);
            expect(await freeSlots(db, own)).toBe(3);
        }));

    it("a Run waiting for its host says so when the environment's template is still being built", () =>
        isolated(async (db) => {
            const org = `org-${randomUUID()}`;
            await perRunPool(db, [org]);
            const cells = directory(db);
            const want = { claimId: claimIdFor(org, 'r-t:base:1'), consumer: 'runtime', runId: 'r-t', environmentId: 'env-t' } as const;
            await db.query(
                `INSERT INTO runtime.runtime_env_templates (org_id, environment_id, pool_id, fingerprint, snapshot_name, state, cell_base) VALUES ($1, 'env-t', $2, 'a1b2c3d4e5f60718', 'snap', 'building', '')`,
                [org, PERRUN],
            );
            expect(await cells.reserveCell(org, want)).toEqual({ refused: 'no_capacity', pool: PERRUN, hostStarting: true, awaitingTemplate: true });
            // A build on another cell base than the pool's is not the one the Run's host waits for.
            await db.query(`UPDATE runtime.runtime_env_templates SET cell_base = 'kodus-cell-old' WHERE org_id = $1`, [org]);
            expect(await cells.reserveCell(org, want)).toEqual({ refused: 'no_capacity', pool: PERRUN, hostStarting: true });
            await db.query(`UPDATE runtime.runtime_env_templates SET state = 'ready', cell_base = '' WHERE org_id = $1`, [org]);
            expect(await cells.reserveCell(org, want)).toEqual({ refused: 'no_capacity', pool: PERRUN, hostStarting: true });
        }));

    it("once the Run's host registered, both sides land on it, in its pool", () =>
        isolated(async (db, s) => {
            const org = `org-${randomUUID()}`;
            await perRunPool(db, [org]);
            await connect(db, s, { slots: 9 });
            const host = await connect(db, s, { poolId: PERRUN, boundKey: `run:${org}/r-1` });
            const cells = directory(db);
            const [base, pr] = [claimIdFor(org, 'r-1:base:1'), claimIdFor(org, 'r-1:pr:1')];
            expect(cellOf(await cells.reserveCell(org, { claimId: base, consumer: 'runtime', runId: 'r-1', sameBackendAs: [pr] }))).toBe(host);
            expect(cellOf(await cells.reserveCell(org, { claimId: pr, consumer: 'runtime', runId: 'r-1', sameBackendAs: [base] }))).toBe(host);
        }));

    it("a side whose own host is still starting waits for it, even once the other side runs on its host: the pair split across hosts never reads as a missing backend", () =>
        isolated(async (db, s) => {
            const org = `org-${randomUUID()}`;
            await perRunPool(db, [org]);
            // A host class the pair (8 GB a side) does not fit: one host per side.
            await db.query(`UPDATE runtime.runtime_host_pools SET status = status || '{"hostClass": {"memoryMb": 15360, "cpus": 8}}' WHERE pool_id = $1`, [PERRUN]);
            const baseHost = await connect(db, s, { poolId: PERRUN, boundKey: `run:${org}/r-3/base`, maxClaimSize: { memoryMb: 12288, cpus: 6 } });
            const cells = directory(db);
            const [base, pr] = [claimIdFor(org, 'r-3:base:1'), claimIdFor(org, 'r-3:pr:1')];
            const size = { memoryMb: 8192, cpus: 4 };
            expect(cellOf(await cells.reserveCell(org, { claimId: base, consumer: 'runtime', runId: 'r-3', side: 'base', size, sameBackendAs: [pr] }))).toBe(baseHost);
            expect(await cells.reserveCell(org, { claimId: pr, consumer: 'runtime', runId: 'r-3', side: 'pr', size, sameBackendAs: [base] })).toEqual({ refused: 'no_capacity', pool: PERRUN, hostStarting: true });
            const prHost = await connect(db, s, { poolId: PERRUN, boundKey: `run:${org}/r-3/pr`, maxClaimSize: { memoryMb: 12288, cpus: 6 } });
            expect(cellOf(await cells.reserveCell(org, { claimId: pr, consumer: 'runtime', runId: 'r-3', side: 'pr', size, sameBackendAs: [base] }))).toBe(prHost);
            // 2026-12-16: the size is the VM. A side whose preset is above its own host's grant still takes that host (the claim asks the grant).
            const large = { memoryMb: 32_768, cpus: 4 };
            const coldHost = await connect(db, s, { poolId: PERRUN, boundKey: `run:${org}/r-3/cold`, maxClaimSize: { memoryMb: 12288, cpus: 6 } });
            expect(cellOf(await cells.reserveCell(org, { claimId: claimIdFor(org, 'r-3:base:cold'), consumer: 'runtime', runId: 'r-3', side: 'cold', size: large }))).toBe(coldHost);
        }));

    it("the other side follows the first side's pool, even when placement would now start elsewhere", () =>
        isolated(async (db, s) => {
            const org = `org-${randomUUID()}`;
            const fallback = await connect(db, s, { slots: 9 });
            const cells = directory(db);
            const [base, pr] = [claimIdFor(org, 'r-2:base:1'), claimIdFor(org, 'r-2:pr:1')];
            // No fleet pool yet: the base goes to the static cell.
            expect(cellOf(await cells.reserveCell(org, { claimId: base, consumer: 'runtime', runId: 'r-2', sameBackendAs: [pr] }))).toBe(fallback);
            // A agent37 pool appears between the two sides: the PR still goes where the base is.
            await perRunPool(db, [org]);
            expect(cellOf(await cells.reserveCell(org, { claimId: pr, consumer: 'runtime', runId: 'r-2', sameBackendAs: [base] }))).toBe(fallback);
        }));

    it("a suite shard waits for its own host on the perRun pool, records its demand under the suite key, and never takes another shard's host, a Run's host or the static cell", () =>
        isolated(async (db, s) => {
            const org = `org-${randomUUID()}`;
            await perRunPool(db, [org]);
            const fallback = await connect(db, s, { slots: 9 });
            const otherShard = await connect(db, s, { poolId: PERRUN, boundKey: `suite:${org}/sr-1/1` });
            const runHost = await connect(db, s, { poolId: PERRUN, boundKey: `run:${org}/sr-1` });
            const cells = directory(db);
            const want = { claimId: claimIdFor(org, 'sr-1:0'), consumer: 'suite', suiteRunId: 'sr-1', shard: 0, environmentId: 'env-1' } as const;

            expect(await cells.reserveCell(org, want)).toEqual({ refused: 'no_capacity', pool: PERRUN, hostStarting: true });
            const demand = (await db.query(`SELECT pool_id, bound_key, environment_id FROM runtime.runtime_pool_demand`)).rows;
            expect(demand).toEqual([{ pool_id: PERRUN, bound_key: `suite:${org}/sr-1/0`, environment_id: 'env-1' }]);
            for (const id of [fallback, otherShard, runHost]) expect(await freeSlots(db, id)).toBe(id === fallback ? 9 : 4);

            const host = await connect(db, s, { poolId: PERRUN, boundKey: `suite:${org}/sr-1/0` });
            expect(cellOf(await cells.reserveCell(org, want))).toBe(host);
        }));

    it("a suite shard's host takes no Run and no other shard", () =>
        isolated(async (db, s) => {
            const org = `org-${randomUUID()}`;
            await perRunPool(db, [org]);
            await connect(db, s, { poolId: PERRUN, boundKey: `suite:${org}/sr-1/0` });
            const cells = directory(db);
            expect(await cells.reserveCell(org, { claimId: claimIdFor(org, 'r-9:base:1'), consumer: 'runtime', runId: 'r-9' })).toMatchObject({ refused: 'no_capacity', hostStarting: true });
            expect(await cells.reserveCell(org, { claimId: claimIdFor(org, 'sr-1:1'), consumer: 'suite', suiteRunId: 'sr-1', shard: 1 })).toMatchObject({ refused: 'no_capacity', hostStarting: true });
        }));

    it('a host the fleet could not make is host_unavailable, naming the pool and why, not a wait', () =>
        isolated(async (db, s) => {
            const org = `org-${randomUUID()}`;
            await perRunPool(db, [org]);
            await connect(db, s, { slots: 9 });
            const cells = directory(db);
            const want = { claimId: claimIdFor(org, 'r-3:base:1'), consumer: 'runtime', runId: 'r-3' } as const;
            await cells.reserveCell(org, want);
            await db.query(`UPDATE runtime.runtime_pool_demand SET failed_at = now(), failure = 'registration_timeout'`);
            expect(await cells.reserveCell(org, want)).toEqual({ refused: 'host_unavailable', pool: PERRUN, reason: 'registration_timeout' });
        }));

    it("an environment's own setup waits for its own host on the perRun pool, under its setup's key, and never takes the static cell; the next setup gets a host of its own", () =>
        isolated(async (db, s) => {
            const org = `org-${randomUUID()}`;
            await perRunPool(db, [org]);
            const fallback = await connect(db, s, { slots: 9 });
            const runHost = await connect(db, s, { poolId: PERRUN, boundKey: `run:${org}/r-1` });
            const cells = directory(db);
            const setup = (key: string) => ({ claimId: claimIdFor(org, `${key}:boot`), consumer: 'setup', environmentId: 'env-1', setupKey: key }) as const;
            const [first, next] = ['env-1:2026-11-27T00:00:00.000Z', 'env-1:2026-11-27T01:00:00.000Z'];

            expect(await cells.reserveCell(org, setup(first))).toEqual({ refused: 'no_capacity', pool: PERRUN, hostStarting: true });
            expect((await db.query(`SELECT pool_id, bound_key, environment_id, run_id FROM runtime.runtime_pool_demand`)).rows).toEqual([
                { pool_id: PERRUN, bound_key: boundKeyOfSetup(org, first), environment_id: 'env-1', run_id: null },
            ]);
            expect(await freeSlots(db, fallback)).toBe(9);
            expect(await freeSlots(db, runHost)).toBe(4);

            const host = await connect(db, s, { poolId: PERRUN, boundKey: boundKeyOfSetup(org, first) });
            expect(cellOf(await cells.reserveCell(org, setup(first)))).toBe(host);
            // A repair boot of the same setup (another claim, the same setup key) reuses that host.
            expect(cellOf(await cells.reserveCell(org, { ...setup(first), claimId: claimIdFor(org, `${first}:repair-1`) }))).toBe(host);

            // The environment's next setup never lands on the previous setup's host: it asks for a host of its own.
            expect(await cells.reserveCell(org, setup(next))).toEqual({ refused: 'no_capacity', pool: PERRUN, hostStarting: true });
            expect((await db.query(`SELECT bound_key FROM runtime.runtime_pool_demand ORDER BY bound_key`)).rows.map((r) => r.bound_key).sort()).toEqual(
                [boundKeyOfSetup(org, first), boundKeyOfSetup(org, next)].sort(),
            );
        }));

    it('an org the agent37 pool does not admit, and a setup of an admitted one that names no setup key, place as before', () =>
        isolated(async (db, s) => {
            const [admitted, other] = [`org-${randomUUID()}`, `org-${randomUUID()}`];
            await perRunPool(db, [admitted]);
            const fallback = await connect(db, s, { slots: 9 });
            const cells = directory(db);
            expect(cellOf(await cells.reserveCell(other, { consumer: 'runtime', runId: 'r-4' }))).toBe(fallback);
            expect(cellOf(await cells.reserveCell(admitted, { consumer: 'setup' }))).toBe(fallback);
            expect((await db.query(`SELECT count(*)::int AS n FROM runtime.runtime_pool_demand`)).rows[0].n).toBe(0);
        }));

    it('a bound cell never serves an acquire that names no Run, through the hub fallback either', () =>
        isolated(async (db, s) => {
            const org = `org-${randomUUID()}`;
            await connect(db, s, { poolId: PERRUN, boundKey: `run:${org}/r-5` });
            expect(await reserveCellRow(db, org)).toBeNull();
            expect(await new PgCellDirectory(db, { sharedClaimCap: 100, inTransaction: savepoint(db) }).reserveCell(org)).toBeNull();
        }));

    it('physical admission skips cordoned cells and cells bound to another Run, and waits for the Run host on a perRun pool', () =>
        isolated(async (db, s) => {
            const org = `org-${randomUUID()}`;
            const key = randomUUID();
            const req: PhysicalAdmissionRequest = {
                organizationId: org,
                kind: 'run',
                key,
                generation: 1,
                ticketOwnerToken: randomUUID(),
                executionId: randomUUID(),
                deadlineAt: new Date(Date.now() + 120_000).toISOString(),
                members: (['base', 'pr'] as const).map((side) => ({ side, idempotencyKey: `${key}:${side}:1` })),
            };
            const cordoned = await connect(db, s, { slots: 9, epoch: true });
            await db.query('UPDATE runtime.runtime_cell_sessions SET cordoned_at = now() WHERE cell_id = $1', [cordoned]);
            await connect(db, s, { poolId: PERRUN, boundKey: `run:${org}/other`, epoch: true });
            const physical = new PgPhysicalAdmissionDirectory(db, { inTransaction: savepoint(db), sharedClaimCap: 100, pools: new PgHostPoolReader(db, { cacheMs: 0 }) });
            expect(await physical.reserve(req)).toMatchObject({ status: 'refused', reason: 'no_cell' });
            const open = await connect(db, s, { slots: 9, epoch: true });
            expect(await physical.reserve(req)).toMatchObject({ status: 'located', cell: { cellId: open } });

            const key2 = randomUUID();
            await perRunPool(db, [org]);
            const run2 = { ...req, key: key2, ticketOwnerToken: randomUUID(), members: req.members.map((m) => ({ ...m, idempotencyKey: m.idempotencyKey.replace(key, key2) })) };
            // On a perRun pool each side has its own VM: the pair is asked again side by side, never placed on one host.
            expect(await physical.splitsSides(run2)).toBe(true);
            expect(await physical.reserve(run2)).toMatchObject({ status: 'refused', reason: 'unavailable', retryable: true });
            const base2 = { ...run2, members: run2.members.filter((m) => m.side === 'base') };
            expect(await physical.reserve(base2)).toMatchObject({ status: 'refused', reason: 'no_capacity', retryable: true });
            expect((await db.query(`SELECT bound_key FROM runtime.runtime_pool_demand`)).rows).toEqual([{ bound_key: `run:${org}/${key2}/base` }]);
            const host = await connect(db, s, { poolId: PERRUN, boundKey: `run:${org}/${key2}/base`, epoch: true });
            expect(await physical.reserve(base2)).toMatchObject({ status: 'located', cell: { cellId: host } });
        }));

    it("physical admission places an environment's own setup on its own perRun host, under its setup's key", () =>
        isolated(async (db, s) => {
            const org = `org-${randomUUID()}`;
            const setupKey = `env-1:${randomUUID()}`;
            const req: PhysicalAdmissionRequest = {
                organizationId: org,
                kind: 'setup',
                key: setupKey,
                generation: 1,
                ticketOwnerToken: randomUUID(),
                executionId: randomUUID(),
                deadlineAt: new Date(Date.now() + 120_000).toISOString(),
                members: [{ side: 'setup', idempotencyKey: `setup:${setupKey}` }],
                setupKey,
                environmentId: 'env-1',
            };
            await perRunPool(db, [org]);
            await connect(db, s, { slots: 9, epoch: true });
            const physical = new PgPhysicalAdmissionDirectory(db, { inTransaction: savepoint(db), sharedClaimCap: 100, pools: new PgHostPoolReader(db, { cacheMs: 0 }) });
            expect(await physical.reserve(req)).toMatchObject({ status: 'refused', reason: 'no_capacity', retryable: true });
            expect((await db.query(`SELECT bound_key, environment_id, run_id FROM runtime.runtime_pool_demand`)).rows).toEqual([
                { bound_key: boundKeyOfSetup(org, setupKey), environment_id: 'env-1', run_id: null },
            ]);
            const host = await connect(db, s, { poolId: PERRUN, boundKey: boundKeyOfSetup(org, setupKey), epoch: true });
            expect(await physical.reserve(req)).toMatchObject({ status: 'located', cell: { cellId: host } });
        }));

    describe("a template's setup (host-providers.md §8.2)", () => {
        const setup = (org: string, boundKey?: string) => ({ claimId: claimIdFor(org, 'setup:s-1:boot'), consumer: 'setup', environmentId: 'env-1', ...(boundKey ? { boundKey } : {}) }) as const;

        it('goes only to the cell bound to its key, whatever pool that cell is in, and records no pool demand', () =>
            isolated(async (db, s) => {
                const org = `org-${randomUUID()}`;
                await perRunPool(db, [org]);
                const shared = await connect(db, s, { slots: 9 });
                const otherTemplate = await connect(db, s, { poolId: PERRUN, boundKey: `template:${org}/env-2` });
                const host = await connect(db, s, { poolId: 'some-other-pool', boundKey: `template:${org}/env-1` });
                const cells = directory(db);

                expect(cellOf(await cells.reserveCell(org, setup(org, `template:${org}/env-1`)))).toBe(host);
                expect(await freeSlots(db, host)).toBe(3);
                expect(await freeSlots(db, shared)).toBe(9);
                expect(await freeSlots(db, otherTemplate)).toBe(4);
                expect((await db.query('SELECT 1 FROM runtime.runtime_pool_demand')).rows).toEqual([]);
            }));

        it('waits for its host while none is bound to the key: never the shared cell, never another template, and not the no-cell answer that ends the setup', () =>
            isolated(async (db, s) => {
                const org = `org-${randomUUID()}`;
                const shared = await connect(db, s, { slots: 9 });
                const other = await connect(db, s, { boundKey: `template:${org}/env-2` });
                const cells = directory(db);

                expect(await cells.reserveCell(org, setup(org, `template:${org}/env-1`))).toEqual({ refused: 'no_capacity', hostStarting: true });
                expect(await freeSlots(db, shared)).toBe(9);
                expect(await freeSlots(db, other)).toBe(4);
                expect((await db.query('SELECT 1 FROM runtime.runtime_pool_demand')).rows).toEqual([]);
            }));

        it("a key of another org's template is ignored: the setup is an ordinary one, and no template-bound cell takes it", () =>
            isolated(async (db, s) => {
                const org = `org-${randomUUID()}`;
                const shared = await connect(db, s, { slots: 9 });
                const foreign = await connect(db, s, { boundKey: `template:other-org/env-1` });
                const cells = directory(db);

                expect(cellOf(await cells.reserveCell(org, setup(org, `template:other-org/env-1`)))).toBe(shared);
                expect(await freeSlots(db, foreign)).toBe(4);
            }));

        it('a setup made for another host is refused once a later build holds the key, and still goes to its own host', () =>
            isolated(async (db, s) => {
                const org = `org-${randomUUID()}`;
                const key = `template:${org}/env-1`;
                const later = await connect(db, s, { boundKey: key, hostId: 'tpl-later' });
                const cells = directory(db);
                const stale = { ...setup(org, key), templateHostId: 'tpl-earlier' };

                // dev 2026-11-28: the earlier build's setup took this host and held its memory until the later build timed out.
                expect(await cells.reserveCell(org, stale)).toEqual(expect.objectContaining({ refused: 'host_unavailable', reason: 'template_host_replaced' }));
                expect(await freeSlots(db, later)).toBe(4);
                expect(cellOf(await cells.reserveCell(org, { ...setup(org, key), templateHostId: 'tpl-later' }))).toBe(later);

                // While its own host is still up beside the later one, the earlier setup keeps it.
                const earlier = await connect(db, s, { boundKey: key, hostId: 'tpl-earlier' });
                expect(cellOf(await cells.reserveCell(org, { ...stale, claimId: claimIdFor(org, 'setup:s-0:boot') }))).toBe(earlier);
            }));

        it('a cell bound to a template takes no other claim: not a Run, not an ordinary setup, not a setup of another template', () =>
            isolated(async (db, s) => {
                const org = `org-${randomUUID()}`;
                const host = await connect(db, s, { poolId: PERRUN, boundKey: `template:${org}/env-1` });
                const cells = directory(db);

                for (const want of [
                    { claimId: claimIdFor(org, 'r-9:base:1'), consumer: 'runtime', runId: 'r-9' },
                    { claimId: claimIdFor(org, 'r-9:base:1'), consumer: 'runtime', runId: 'r-9', boundKey: `template:${org}/env-1` },
                    setup(org),
                ] as const) {
                    expect(await cells.reserveCell(org, want)).toBeNull();
                }
                expect(await cells.reserveCell(org, setup(org, `template:${org}/env-2`))).toEqual({ refused: 'no_capacity', hostStarting: true });
                expect(await reserveCellRow(db, org)).toBeNull();
                expect(await freeSlots(db, host)).toBe(4);
            }));
    });
});
