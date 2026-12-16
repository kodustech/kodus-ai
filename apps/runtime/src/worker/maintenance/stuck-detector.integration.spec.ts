import { Pool } from 'pg';

import { ensureRuntimeSchema } from '../../shared/persistence/runtime-schema';
import { isolatedDatabase } from '../../testing/isolated-database';
import { PgSuiteRuns, type SuiteRunRecord } from '../suite/pg-suite-runs';
import { PgStuckSource } from './stuck-detector';

const database = isolatedDatabase(process.env.RUNTIME_IT_DATABASE_URL ?? '', 'stuck_suite_shards');
const url = database.url;
const skip = !url || process.env.SKIP_INTEGRATION === 'true';

const record = (suiteRunId: string, mode: SuiteRunRecord['mode']): SuiteRunRecord => ({
    suiteRunId,
    organizationId: 'org-a',
    environmentId: 'env-1',
    repositoryId: 'repo-1',
    mode,
    prNumber: 7,
    prSha: 'a'.repeat(40),
    mergeBase: 'b'.repeat(40),
    mainSha: 'b'.repeat(40),
    requestedAt: new Date('2026-11-23T12:00:00.000Z'),
});

(skip ? describe.skip : describe)('the stuck detector reads the planned suite shards (real Postgres)', () => {
    let pool: Pool;
    let runs: PgSuiteRuns;
    let source: PgStuckSource;

    beforeAll(async () => {
        await database.create();
        pool = new Pool({ connectionString: url, max: 2 });
        await ensureRuntimeSchema(pool);
        runs = new PgSuiteRuns(pool);
        source = new PgStuckSource(pool, async () => [], async () => []);
    });
    afterAll(async () => {
        await pool?.end();
        await database.drop();
    });
    beforeEach(async () => {
        for (const t of ['runtime_suite_results', 'runtime_suite_shards', 'runtime_suite_runs']) await pool.query(`DELETE FROM runtime.${t}`);
    });

    it('returns the shards still planned of a run that has not ended, with the run mode, and leaves out the running, the blocked and those of a finished run', async () => {
        await runs.create(record('sr-live', 'run'));
        await runs.savePlan('org-a', 'sr-live', [{ shard: 0, specs: ['a'] }, { shard: 1, specs: ['b'] }, { shard: 2, specs: ['c'] }]);
        await runs.markShard('org-a', 'sr-live', 1, 'running', new Date());
        await runs.recordShardBlocker('org-a', 'sr-live', 2, { kind: 'resources', signature: 'no_capacity', message: 'No host had room' });
        await runs.create(record('sr-done', 'ci'));
        await runs.savePlan('org-a', 'sr-done', [{ shard: 0, specs: ['a'] }]);
        await runs.finish('org-a', 'sr-done', 'passed', new Date());
        const rows = await source.suiteShards();
        expect(rows.map((r) => [r.suiteRunId, r.shard, r.mode, r.state, r.blocked])).toEqual([['sr-live', 0, 'run', 'planned', false], ['sr-live', 2, 'run', 'planned', true]]);
        expect(rows[0]).toMatchObject({ organizationId: 'org-a', environmentId: 'env-1' });
        expect(Number.isNaN(Date.parse(rows[0].updatedAt))).toBe(false);
    });
});
