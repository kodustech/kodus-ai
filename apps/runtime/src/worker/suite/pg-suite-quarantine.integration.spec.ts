import { Pool } from 'pg';
import { ensureRuntimeSchema } from '../../shared/persistence/runtime-schema';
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
        await ensureRuntimeSchema(pool);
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
                actor: 'owner',
                expectedVersion: 0,
                observedAt: Date.now(),
            });
        await Promise.all([toggle(), toggle()]);
        expect(await store.listSpecEvents(scope, 'checkout')).toHaveLength(1);
        expect((await store.quarantined(scope)).size).toBe(1);
        expect(await store.deleteFlow(scope, a.flow_id, 1)).toBe(true);
        expect(await store.listFlows(scope)).toMatchObject([
            { name: 'B', specs: [{ spec: 'checkout' }] },
        ]);
        expect(
            await store.listSpecs({ ...scope, organizationId: 'other' }),
        ).toEqual([]);
    });
    it('ignores obsolete heads, journals independent current-main observations once and releases on the third',async () => {
        const req = {...scope,prNumber:3};
        await pool.query("INSERT INTO runtime.runtime_pr_fences VALUES ('org','repo',3,1,'head')");
        const test = {spec:'payment',title:'submit',class:'pre_existing' as const,blocks:false,finding:false,baseDrift:0};
        const evidence = {kind:'classification' as const,observedAt:1,runId:'r',currentSha:null,test};
        await store.observe(req,'payment','stale',{...evidence,sha:'obsolete'});
        expect(await store.listSpecEvents(req,'payment')).toHaveLength(0);
        await store.observe(req,'payment','r',{...evidence,sha:'head'});
        await pool.query(`INSERT INTO runtime.runtime_environment_setups (organization_id,environment_id,repository_id,setup_key,state,requested_at,updated_at,record)
            VALUES ('org','env','repo','setup','ready',now(),now(),'{"sha":"main"}')`);
        for (const i of [2,3,4]) {
            const observe = () => store.observe(req,'payment',String(i),{kind:'main',sha:'main',currentSha:null,observedAt:i,runId:String(i),cleanFullSpec:true});
            await Promise.all([observe(),observe()]);
        }
        expect((await store.quarantined(req)).has('payment')).toBe(false);
        expect(await store.listSpecEvents(req,'payment')).toHaveLength(4);
    });
});
