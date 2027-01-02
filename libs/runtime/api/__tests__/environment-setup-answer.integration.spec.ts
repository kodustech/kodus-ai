import { randomUUID } from 'crypto';

import { Pool } from 'pg';

import { ensureRuntimeSchema } from '../../../../apps/runtime/src/shared/persistence/runtime-schema';
import { isolatedDatabase } from '../../../../apps/runtime/src/testing/isolated-database';
import type { EnvironmentSetupRecord } from '../../run/environment-setup';
import { PgEnvironmentSetupStore } from '../../run/adapters/pg-environment-setup.store';
import { PgSql } from '../../run/adapters/pg-sql';
import { EnvironmentViewBuilder } from '../application/use-cases/environment-view';
import type { ProductEnvironment } from '../domain/ports';
import { PgEnvironmentSetupReader } from '../infrastructure/pg-runtime-readers';

// The environment view's state over the setups the worker wrote to a real Postgres (runtime.runtime_environment_setups),
// read with the API's reader. A request B made while an earlier setup A ran waited past its turn and wrote nothing
// (its saves yield to A while A runs); A then ended. The view must show A's end, not "Setting up" for good.
// Opt-in: RUNTIME_IT_DATABASE_URL, in a leased database of its own.
const database = isolatedDatabase(process.env.RUNTIME_IT_DATABASE_URL ?? '', 'setup_answer');
const skip = !database.url || process.env.SKIP_INTEGRATION === 'true';

const ORG = 'org-a';
const HOUR = 3_600_000;
const T0 = Date.parse('2026-12-20T00:00:00.000Z');
const at = (ms: number) => new Date(T0 + ms).toISOString();

(skip ? describe.skip : describe)('the environment view over the stored setups (integration, real Postgres)', () => {
    let pool: Pool;
    let setups: PgEnvironmentSetupStore;
    let reader: PgEnvironmentSetupReader;

    beforeAll(async () => {
        await database.create();
        pool = new Pool({ connectionString: database.url, max: 4 });
        await ensureRuntimeSchema(pool);
        const sql = new PgSql(() => pool);
        setups = new PgEnvironmentSetupStore(sql);
        reader = new PgEnvironmentSetupReader(sql);
    });
    afterAll(async () => {
        await pool?.end();
        await database.drop();
    });

    const product = (environmentId: string, setupRequestedAt: string): ProductEnvironment => ({
        environmentId,
        organizationId: ORG,
        teamId: 'team-1',
        repositoryId: 'repo-1',
        repositoryName: 'acme/shop',
        state: 'setup_requested',
        setupRequestedAt,
        createdAt: at(0),
        updatedAt: setupRequestedAt,
    });

    const setup = (environmentId: string, requestedAt: string, patch: Partial<EnvironmentSetupRecord> = {}): EnvironmentSetupRecord => ({
        environmentId,
        organizationId: ORG,
        repositoryId: 'repo-1',
        key: `${environmentId}:${requestedAt}`,
        state: 'setting_up',
        steps: [{ name: 'requested', state: 'done', startedAt: requestedAt }],
        blockers: [],
        requestedAt,
        updatedAt: requestedAt,
        ...patch,
    });

    /** The view's state and the status route's, which must agree; read at `now`. */
    const stateOf = async (env: ProductEnvironment, now: number) => {
        const builder = new EnvironmentViewBuilder(
            { listByOrganization: async () => [env], get: async (_o: string, id: string) => (id === env.environmentId ? env : null) } as never,
            { list: async () => [] } as never,
            { blockedForRuns: async () => [], approvals: async () => [] } as never,
            () => new Date(now),
            reader,
        );
        const found = await builder.source(ORG, env.environmentId);
        const view = await builder.view(found!.env, found!.runs, false);
        const [status] = await builder.statuses(ORG, null);
        expect(status.state).toBe(view.state);
        return { state: view.state, setup: view.setup?.state };
    };

    it.each(['active', 'blocked'] as const)('shows the earlier setup ended %s after a request whose setup waited past its turn and wrote nothing', async (end) => {
        const environmentId = randomUUID();
        // A asked at 0 runs past 6 h; B asked at 3 h waits for it and expires at 6 h, its saves yielding to A.
        const a = setup(environmentId, at(0));
        await setups.save(a);
        const b = setup(environmentId, at(3 * HOUR), { updatedAt: at(6 * HOUR) });
        await setups.save(b, { yieldTo: [a.key] });
        await setups.save({ ...b, state: 'blocked', blockers: [{ kind: 'platform', signature: 'setup:turn_timeout', message: 'timed out', at: at(6 * HOUR) }], finishedAt: at(6 * HOUR) } as EnvironmentSetupRecord, { yieldTo: [a.key] });
        const env = product(environmentId, b.requestedAt);
        expect(await stateOf(env, T0 + 6 * HOUR + 60_000)).toEqual({ state: 'setting_up', setup: 'setting_up' });

        await setups.save({ ...a, state: end, updatedAt: at(6 * HOUR + 5 * 60_000), finishedAt: at(6 * HOUR + 5 * 60_000) });
        expect(await stateOf(env, T0 + 6 * HOUR + 10 * 60_000)).toEqual({ state: end, setup: end });
    });

    it('a request whose setup is still queued past 3 h reads as requested when the earlier one ends, then shows its own end', async () => {
        const environmentId = randomUUID();
        const a = setup(environmentId, at(0));
        await setups.save(a);
        await setups.save({ ...a, state: 'active', updatedAt: at(4 * HOUR), finishedAt: at(4 * HOUR) });
        const env = product(environmentId, at(3 * HOUR));
        expect(await stateOf(env, T0 + 6 * HOUR + 10 * 60_000)).toEqual({ state: 'setup_requested', setup: 'active' });

        const b = setup(environmentId, at(3 * HOUR), { updatedAt: at(6 * HOUR + 20 * 60_000) });
        await setups.save(b);
        await setups.save({ ...b, state: 'blocked', finishedAt: at(7 * HOUR) });
        expect(await stateOf(env, T0 + 7 * HOUR)).toEqual({ state: 'blocked', setup: 'blocked' });
    });

    it('a fresh request after the last setup ended reads as requested until its own record lands', async () => {
        const environmentId = randomUUID();
        await setups.save(setup(environmentId, at(0), { state: 'active', updatedAt: at(HOUR), finishedAt: at(HOUR) }));
        const asked = at(HOUR + 10 * 60_000);
        const env = product(environmentId, asked);
        expect(await stateOf(env, T0 + HOUR + 10 * 60_000 + 2_000)).toEqual({ state: 'setup_requested', setup: 'active' });

        await setups.save(setup(environmentId, asked, { updatedAt: at(HOUR + 10 * 60_000 + 3_000) }));
        expect(await stateOf(env, T0 + HOUR + 10 * 60_000 + 4_000)).toEqual({ state: 'setting_up', setup: 'setting_up' });
    });

    it('counts a Run, a suite of a pull request and a preview as a use of the environment, never a main baseline nor another environment', async () => {
        const since = new Date(at(HOUR));
        const used = (e: string) => reader.usedSince(ORG, e, since);
        const run = (e: string, when: number) => pool.query(`INSERT INTO runtime.runtime_runs (run_id, organization_id, environment_id, requested_at, updated_at) VALUES ($1, $2, $3, $4, $4)`, [randomUUID(), ORG, e, at(when)]);
        const suite = (e: string, mode: string) => pool.query(
            `INSERT INTO runtime.runtime_suite_runs (suite_run_id, organization_id, environment_id, repository_id, mode, main_sha, requested_at, updated_at) VALUES ($1, $2, $3, 'repo-1', $4, $5, $6, $6)`,
            [randomUUID(), ORG, e, mode, 'a'.repeat(40), at(2 * HOUR)],
        );
        await run('use-old', 0);
        await suite('use-old', 'baseline');
        await run('use-run', 2 * HOUR);
        await suite('use-suite', 'pr');
        await pool.query(
            `INSERT INTO runtime.runtime_previews (preview_id, org_id, environment_id, repository_id, repository_full_name, run_id, side, sha, host, state, opened_by, created_at, updated_at, expires_at)
             VALUES ('pv-1', $1, 'use-preview', 'repo-1', 'acme/shop', 'r', 'pr', $2, 'h', 'stopped', 'u', $3, $3, $3)`,
            [ORG, 'a'.repeat(40), at(2 * HOUR)],
        );
        expect(await Promise.all(['use-old', 'use-run', 'use-suite', 'use-preview', 'use-none'].map(used))).toEqual([false, true, true, true, false]);
    });
});
