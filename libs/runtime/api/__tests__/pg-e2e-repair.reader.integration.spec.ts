import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { Pool } from 'pg';

import { ensureRuntimeSchema } from '../../../../apps/runtime/src/shared/persistence/runtime-schema';
import { isolatedDatabase } from '../../../../apps/runtime/src/testing/isolated-database';
import { PgE2eRepairReader } from '../infrastructure/pg-e2e-repair.reader';
import { RuntimeReadDb } from '../infrastructure/runtime-read-db';

const database = isolatedDatabase(process.env.RUNTIME_IT_DATABASE_URL ?? '', 'e2e_repair');
(database.url ? describe : describe.skip)('PgE2eRepairReader, as the read-only role', () => {
    let pool: Pool;
    let db: RuntimeReadDb;
    let reader: PgE2eRepairReader;
    const role = 'repair_reader_' + randomUUID().replaceAll('-', '');
    let n = 0;

    beforeAll(async () => {
        await database.create();
        pool = new Pool({ connectionString: database.url });
        await ensureRuntimeSchema(pool);
        const password = randomUUID();
        await pool.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}'`);
        await pool.query(readFileSync(resolve(__dirname, '../../../../scripts/runtime/runtime-reader-grants.sql'), 'utf8').replaceAll('kodus_runtime_reader', role));
        const url = new URL(database.url);
        url.username = role;
        url.password = password;
        db = new RuntimeReadDb(url.toString());
        reader = new PgE2eRepairReader(db);
    });
    afterAll(async () => {
        await db?.onModuleDestroy();
        if (pool) {
            await pool.query(`DROP OWNED BY "${role}"`);
            await pool.query(`DROP ROLE "${role}"`);
        }
        await pool?.end();
        await database.drop();
    });

    const run = async (over: Record<string, unknown> = {}) => {
        const row = { suite_run_id: `run-${++n}`, organization_id: 'org', environment_id: 'env', repository_id: 'repo', mode: 'baseline', state: 'failed', main_sha: 'm1', requested_at: new Date(Date.UTC(2026, 0, 1, 0, n)), ...over };
        const keys = Object.keys(row);
        await pool.query(`INSERT INTO runtime.runtime_suite_runs (${keys.join(',')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(',')})`, Object.values(row));
        return row;
    };
    const result = (r: { suite_run_id: string; organization_id: string }, phase: string, spec: string, status: string, tests: unknown[]) =>
        pool.query('INSERT INTO runtime.runtime_suite_results (suite_run_id, phase, spec, organization_id, shard, status, tests) VALUES ($1,$2,$3,$4,0,$5,$6::jsonb)', [r.suite_run_id, phase, spec, r.organization_id, status, JSON.stringify(tests)]);
    /** One run of a spec on main; `sig` absent is a pass. */
    const main = async (spec: string, sig?: string, over: Record<string, unknown> = {}) => {
        const r = await run(over);
        const status = sig ? 'failed' : 'passed';
        await pool.query(
            `INSERT INTO runtime.runtime_suite_main_observations (suite_run_id, organization_id, environment_id, main_sha, suite_digest, spec, status, error_signature, tests, source, observed_at)
             VALUES ($1,$2,$3,$4,'d',$5,$6,$7,$8::jsonb,'baseline',$9)`,
            [r.suite_run_id, r.organization_id, r.environment_id, r.main_sha, spec, status, sig ?? null, JSON.stringify([{ title: 't', status, ...(sig ? { errorSignature: sig } : {}) }]), r.requested_at],
        );
        const error = (e: string) => [{ title: 't', status, attempts: [{ status: 'failed', ms: 1, error: 'first' }, { status: 'failed', ms: 1, error: e }] }];
        if (sig) await result(r, r.mode === 'baseline' ? 'shard' : 'rerun_main', spec, 'failed', error(`full ${sig}`));
        if (sig && r.mode === 'ci') await result(r, 'shard', spec, 'failed', error('the error of the pull request'));
    };

    it('finds only what always fails on main, with the error main gave', async () => {
        await main('always.cy.ts', 'boom');
        await main('always.cy.ts', 'boom', { main_sha: 'm2', mode: 'ci' });
        await main('once.cy.ts', 'boom');
        await main('fixed.cy.ts', 'boom');
        await main('fixed.cy.ts', 'boom');
        await main('fixed.cy.ts');
        await main('flaky.cy.ts');
        await main('flaky.cy.ts', 'boom');
        await main('flaky.cy.ts', 'boom');
        await main('changing.cy.ts', 'one');
        await main('changing.cy.ts', 'two');
        for (const other of [{ organization_id: 'other' }, { environment_id: 'other' }, { repository_id: 'other' }]) for (let i = 0; i < 2; i++) await main('elsewhere.cy.ts', 'boom', other);

        expect(await reader.failingOnMain('org', 'env', 'repo', 50)).toEqual([{ spec: 'always.cy.ts', title: 't', signature: 'boom', mainSha: 'm2', error: 'full boom' }]);
        expect(await reader.failingOnMain('org', 'env', 'repo', 0)).toEqual([]);
    });

    it('reads the newest finished CI run of the pull request, its first pass only', async () => {
        const pr = { mode: 'ci', pr_number: 7, pr_sha: 'c1' };
        const old = await run({ ...pr, pr_sha: 'c0' });
        await result(old, 'shard', 'a.cy.ts', 'failed', [{ title: 't', status: 'failed' }]);
        const done = await run({ ...pr, state: 'passed' });
        await result(done, 'shard', 'a.cy.ts', 'passed', [{ title: 't', status: 'passed', attempts: [{}] }]);
        await result(done, 'rerun_pr', 'a.cy.ts', 'failed', []);
        await result(done, 'shard', 'b.cy.ts', 'passed', []);
        await run({ ...pr, state: 'running', pr_sha: 'c2' });
        await run({ ...pr, state: 'cancelled', pr_sha: 'c3' });
        await run({ ...pr, organization_id: 'other', state: 'passed', pr_sha: 'c4' });

        expect(await reader.latestOnPullRequest('org', 'env', 'repo', 7, ['a.cy.ts'])).toEqual({ suiteRunId: done.suite_run_id, headSha: 'c1', results: [{ spec: 'a.cy.ts', status: 'passed', tests: [{ title: 't', status: 'passed', attempts: [{}] }] }] });
        expect(await reader.latestOnPullRequest('org', 'env', 'repo', 8, ['a.cy.ts'])).toBeNull();
    });
});
