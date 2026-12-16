import { Pool } from 'pg';
import { ensureRuntimeSchema, RUNTIME_MIGRATIONS } from '../../shared/persistence/runtime-schema';
import { isolatedDatabase } from '../../testing/isolated-database';
import { PgSuiteQuarantine } from './pg-suite-quarantine';

const database = isolatedDatabase(
    process.env.RUNTIME_IT_DATABASE_URL ?? '',
    'suite_quarantine',
);
(database.url && process.env.SKIP_INTEGRATION !== 'true'
    ? describe
    : describe.skip)('suite quarantine journal', () => {
    const scope = {
        organizationId: 'org',
        environmentId: 'env',
        repositoryId: 'repo',
    };
    let pool: Pool;
    let store: PgSuiteQuarantine;
    beforeAll(async () => {
        await database.create();
        pool = new Pool({ connectionString: database.url });
        await ensureRuntimeSchema(pool, RUNTIME_MIGRATIONS.filter(m => m.version <= 83));
        expect(await ensureRuntimeSchema(pool)).toContain(84);
        expect(await ensureRuntimeSchema(pool)).toEqual([]);
        store = new PgSuiteQuarantine(pool);
    });
    afterAll(async () => {
        await pool?.end();
        await database.drop();
    });
    it('serializes retries and preserves independent memberships', async () => {
        const a = await store.createFlow(scope, 'A');
        const b = await store.createFlow(scope, 'B');
        for (const flow of [a, b])
            await store.setFlowSpecs(scope, flow.flow_id, 0, [
                { repositoryId: 'repo', spec: 'checkout' },
            ]);
        const toggle = () =>
            store.observe(scope, 'checkout', 'request', {
                kind: 'manual',
                state: 'quarantined',
                reason: 'unstable',
                signature: 'known',
                actor: 'owner',
                expectedVersion: 0,
                observedAt: Date.now(),
            });
        await Promise.all([toggle(), toggle()]);
        expect(await store.listSpecEvents(scope, 'checkout')).toHaveLength(1);
        expect((await store.quarantined(scope)).size).toBe(1);
        expect((await store.quarantinedTests(scope)).size).toBe(0);
        expect(await store.deleteFlow(scope, a.flow_id, 1)).toBe(true);
        expect(await store.listFlows(scope)).toMatchObject([
            { name: 'B', specs: [{ spec: 'checkout' }] },
        ]);
        expect(
            await store.listSpecs({ ...scope, organizationId: 'other' }),
        ).toEqual([]);
    });
    it('merges concurrent discoveries into a manually edited flow and preserves quarantine', async () => {
        const repo = {...scope, environmentId: 'sync'};
        const flow = await store.createFlow(repo, 'Checkout', 'Manual description');
        await store.setFlowSpecs(repo, flow.flow_id, 0, [{repositoryId: repo.repositoryId, spec: 'manual'}]);
        await store.observe(repo, 'cart', 'request', {
            kind: 'manual',
            state: 'quarantined',
            reason: 'unstable',
            signature: 'known',
            actor: 'owner',
            expectedVersion: 0,
            observedAt: 1,
        });
        const before = (await store.listSpecs(repo)).find(s => s.spec === 'cart');
        const catalog = {specs:['cart','pay'], flows:[{name:'checkout',specs:['cart']},{name:'Payments',specs:['pay']}]};
        await Promise.all([store.syncCatalog(repo, catalog), store.syncCatalog(repo, catalog)]);
        expect((await store.listSpecs(repo)).find(s => s.spec === 'cart')).toEqual(before);
        const flows = await store.listFlows(repo);
        expect(flows).toHaveLength(2);
        expect(flows.find((f) => f.name === 'Checkout')).toMatchObject({
            description: 'Manual description',
            specs: [{ spec: 'cart' }, { spec: 'manual' }],
        });
        expect(flows.find((f) => f.name === 'Payments')).toMatchObject({
            specs: [{ spec: 'pay' }],
        });
    });

    it('ignores obsolete heads, journals independent current-main observations once and releases on the third', async () => {
        const req = { ...scope, prNumber: 3 };
        await pool.query(
            "INSERT INTO runtime.runtime_pr_fences VALUES ('org','repo',3,1,'head')",
        );
        const test = {
            spec: 'payment',
            title: 'submit',
            class: 'flaky' as const,
            prSignature: 'known',
            blocks: false,
            finding: false,
            baseDrift: 0,
        };
        const evidence = {
            kind: 'classification' as const,
            observedAt: 1,
            runId: 'r',
            currentSha: null,
            test,
        };
        await store.observe(req, 'payment', 'stale', {
            ...evidence,
            sha: 'obsolete',
        });
        expect(await store.listSpecEvents(req, 'payment')).toHaveLength(0);
        await store.observe(req, 'payment', 'r', { ...evidence, sha: 'head' });
        await pool.query(`INSERT INTO runtime.runtime_environment_setups (organization_id,environment_id,repository_id,setup_key,state,requested_at,updated_at,record)
            VALUES ('org','env','repo','setup','ready',now(),now(),'{"sha":"main"}')`);
        for (const i of [2,3,4]) {
            const observe = () => store.observe(req,'payment',String(i),{kind:'main',sha:'main',currentSha:null,observedAt:i,runId:String(i),cleanFullSpec:true});
            await Promise.all([observe(),observe()]);
        }
        expect((await store.quarantined(req)).has('payment')).toBe(false);
        expect(await store.listSpecEvents(req, 'payment')).toHaveLength(4);
    });
    it('counts only distinct heads for the same failure, including across PRs', async () => {
        const req = { ...scope, environmentId: 'threshold', prNumber: 9 };
        await store.setPolicy(req, 'threshold', {
            expectedVersion: 0, autoEntry: true, entryFlakyCount: 3,
            recoveryTarget: 3, actor: 'owner', reason: 'threshold',
        });
        const observe = async (n: number, sha: string, signature: string, prNumber = 9) => {
            const runId = 'threshold-' + n;
            await pool.query(`INSERT INTO runtime.runtime_suite_runs
                (suite_run_id,organization_id,environment_id,repository_id,mode,state,main_sha,pr_number,pr_sha,requested_at)
                VALUES ($1,'org','threshold','repo','ci','passed','main',$4,$2,$3) ON CONFLICT DO NOTHING`,
                [runId, sha, new Date(n), prNumber]);
            await store.observeTest({ ...req, prNumber }, 'checkout', 'pay', runId, {
                kind: 'classification', sha, currentSha: null, runId, observedAt: n,
                test: { spec: 'checkout', title: 'pay', class: 'flaky', prSignature: signature,
                    blocks: false, finding: false, baseDrift: 0 },
            });
        };
        await observe(1, 'a', 'one');
        await observe(2, 'b', 'one');
        await observe(3, 'b', 'two');
        await observe(3, 'b', 'two');
        expect((await store.quarantinedTests(req)).size).toBe(0);
        await observe(4, 'b', 'two');
        await observe(5, 'c', 'two', 10);
        await observe(6, 'b', 'two');
        expect((await store.quarantinedTests(req)).size).toBe(0);
        await observe(7, 'd', 'two', 11);
        expect((await store.quarantinedTests(req)).get('checkout')).toMatchObject([{ title: 'pay', signature: 'two' }]);
    });

    it('resets conflicting policies on manual overrides and records both policies', async () => {
        const repo = { ...scope, repositoryId: 'manual-overrides' };
        const audit = { actor: 'owner', reason: 'override' };
        await store.setTestPolicy(repo, 'cart', 'pay', '1', { ...audit, policy: 'never', expectedVersion: 0 });
        await store.toggleTest(repo, 'cart', 'pay', '2', { ...audit, state: 'quarantined', signature: 'known', expectedVersion: 1 });
        await store.setTestPolicy(repo, 'cart', 'pay', '3', { ...audit, policy: 'always', expectedVersion: 2 });
        await store.toggleTest(repo, 'cart', 'pay', '4', { ...audit, state: 'active', expectedVersion: 3 });
        const events = await pool.query(`SELECT evidence FROM runtime.runtime_suite_test_quarantine_events
            WHERE repository_id=$1 AND event_key LIKE 'manual:%' ORDER BY event_key`, [repo.repositoryId]);
        expect(events.rows).toMatchObject([
            { evidence: { previousPolicy: 'never', policy: 'automatic' } },
            { evidence: { previousPolicy: 'always', policy: 'automatic' } },
        ]);
        const saved = await pool.query(`SELECT state,policy,signature FROM runtime.runtime_suite_test_quarantine
            WHERE repository_id=$1`, [repo.repositoryId]);
        expect(saved.rows).toEqual([{ state: 'active', policy: 'automatic', signature: null }]);
    });

    it('batches main observations and counts a replay only once per test', async () => {
        const repo = { ...scope, environmentId: 'batch' };
        await pool.query(`INSERT INTO runtime.runtime_environment_setups
            (organization_id,environment_id,repository_id,setup_key,state,requested_at,updated_at,record)
            VALUES ('org','batch','repo','batch','ready',now(),now(),'{"sha":"main"}')`);
        const observations = ['pay','coupon'].map((title) => ({ spec: 'cart', title, clean: title === 'pay' }));
        for (const { spec, title } of observations) {
            await store.toggleTest(repo, spec, title, 'manual', {
                state: 'quarantined', signature: 'known', expectedVersion: 0, actor: 'owner', reason: 'flaky',
            });
        }
        const start = Date.now() + 1000;
        for (const [i, runId] of ['one', 'one', 'two'].entries()) {
            await store.observeMain(repo, { runId, sha: 'main', observedAt: start + i }, observations);
        }
        expect((await store.quarantinedTests(repo)).get('cart')).toEqual([
            { title: 'coupon', signature: 'known', version: 3, reason: 'flaky' },
            { title: 'pay', signature: 'known', version: 3, reason: 'flaky' },
        ]);
        const persisted = await pool.query(`SELECT title,green_streak FROM runtime.runtime_suite_test_quarantine
            WHERE organization_id=$1 AND environment_id=$2 AND repository_id=$3 AND spec='cart' ORDER BY title`,
            [repo.organizationId, repo.environmentId, repo.repositoryId]);
        expect(persisted.rows).toEqual([{ title: 'coupon', green_streak: 0 }, { title: 'pay', green_streak: 2 }]);
        await store.observeMain(repo, { runId: 'three', sha: 'main', observedAt: start + 3 }, observations);
        expect((await store.quarantinedTests(repo)).get('cart')).toEqual([{ title: 'coupon', version: 4, reason: 'flaky', signature: 'known' }]);
    });

    it('stores test identity, signature, manual policy and audit within the tenant scope', async () => {
        const s = { ...scope, environmentId: 'test-scope' };
        await store.toggleTest(s, 'checkout.cy.ts', 'coupon', 'one', {
            expectedVersion: 0,
            state: 'quarantined',
            signature: 'AssertionError: coupon expired',
            actor: 'owner',
            reason: 'flaky coupon',
        });
        await store.toggleTest(s, 'checkout.cy.ts', 'coupon', 'one', {
            expectedVersion: 0,
            state: 'quarantined',
            signature: 'AssertionError: coupon expired',
            actor: 'owner',
            reason: 'flaky coupon',
        });
        const known = await store.quarantinedTests(s);
        expect(known.get('checkout.cy.ts')).toMatchObject([
            {
                title: 'coupon',
                signature: 'AssertionError: coupon expired',
                version: 1,
            },
        ]);
        expect(
            await store.quarantinedTests({ ...s, organizationId: 'other' }),
        ).toEqual(new Map());
        await store.setTestPolicy(s, 'checkout.cy.ts', 'coupon', 'two', {
            expectedVersion: 1,
            policy: 'never',
            actor: 'owner',
            reason: 'must block',
        });
        expect((await store.quarantinedTests(s)).size).toBe(0);
        await expect(
            store.setTestPolicy(s, 'checkout.cy.ts', 'coupon', 'three', {
                expectedVersion: 1,
                policy: 'always',
                actor: 'owner',
                reason: 'stale',
            }),
        ).rejects.toThrow('version conflict');
        await store.setPolicy(s, 'env-policy', {
            expectedVersion: 0,
            autoEntry: false,
            entryFlakyCount: 2,
            recoveryTarget: 4,
            actor: 'owner',
            reason: 'controlled rollout',
        });
        expect(await store.policy(s)).toEqual({
            autoEntry: false,
            entryFlakyCount: 2,
            recoveryTarget: 4,
        });
        const events = await pool.query(
            `SELECT event_key FROM runtime.runtime_suite_test_quarantine_events
            WHERE organization_id=$1 AND environment_id=$2 AND repository_id=$3 AND spec=$4 AND title=$5 ORDER BY event_key`,
            ['org', 'test-scope', 'repo', 'checkout.cy.ts', 'coupon'],
        );
        expect(events.rows.map((r) => r.event_key)).toEqual([
            'manual:one',
            'policy:two',
        ]);
    });
});
