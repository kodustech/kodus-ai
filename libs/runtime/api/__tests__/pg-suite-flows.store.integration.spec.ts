import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { RuntimeReadDb } from '../infrastructure/runtime-read-db';
import { SuiteCatalogChangedHandler } from '../../../../apps/runtime/src/worker/commands/suite-catalog-changed.handler';
import { Pool } from 'pg';
import { ensureRuntimeSchema } from '../../../../apps/runtime/src/shared/persistence/runtime-schema';
import { isolatedDatabase } from '../../../../apps/runtime/src/testing/isolated-database';
import { PgSuiteQuarantine } from '../../../../apps/runtime/src/worker/suite/pg-suite-quarantine';
import { PgSuiteFlowsStore } from '../infrastructure/pg-suite-flows.store';

const database = isolatedDatabase(
    process.env.RUNTIME_IT_DATABASE_URL ?? '',
    'flow_catalog',
);
(database.url ? describe : describe.skip)('Proof Flow catalog', () => {
    let pool: Pool;
    let db: RuntimeReadDb;
    const role = 'proof_reader_' + randomUUID().replaceAll('-', '');
    beforeAll(async () => {
        await database.create();
        pool = new Pool({ connectionString: database.url });
        await ensureRuntimeSchema(pool);
        const password = randomUUID();
        await pool.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}'`);
        await pool.query(
            readFileSync(
                resolve(
                    __dirname,
                    '../../../../scripts/runtime/runtime-reader-grants.sql',
                ),
                'utf8',
            ).replaceAll('kodus_runtime_reader', role),
        );
        const url = new URL(database.url);
        url.username = role;
        url.password = password;
        db = new RuntimeReadDb(url.toString());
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
    it('reads isolated memberships and audit history after concurrent repeat delivery', async () => {
        const scope = {
            organizationId: 'org',
            environmentId: 'env',
            repositoryId: 'repo',
        };
        const writer = new PgSuiteQuarantine(pool),
            reader = new PgSuiteFlowsStore(db);
        const handler = new SuiteCatalogChangedHandler(writer);
        const command = {
            organizationId: 'org',
            environmentId: 'env',
            actor: 'owner',
            requestId: randomUUID(),
            mutation: { kind: 'create', name: 'Empty', description: '' },
        };
        await handler.handle(command);
        await handler.handle(command);
        for (const name of ['A', 'B']) {
            const f = await writer.createFlow(scope, name);
            await writer.setFlowSpecs(scope, f.flow_id, 0, [
                { repositoryId: 'repo', spec: 'checkout' },
            ]);
            await expect(
                writer.setFlowSpecs(scope, f.flow_id, 0, []),
            ).rejects.toThrow('version conflict');
        }
        const toggle = () =>
            writer.toggle(scope, 'checkout', 'retry', {
                actor: 'owner',
                reason: 'flaky',
                signature: 'known',
                expectedVersion: 0,
                state: 'quarantined',
            });
        await Promise.all([toggle(), toggle()]);
        // The old spec exception remains auditable, but grants no test exemption.
        expect(await reader.summary('org', 'env')).toMatchObject({ quarantinedCount: 0 });
        expect(await reader.specs('org', 'env', 10, 0)).toMatchObject({
            items: [{ repositoryId: 'repo', spec: 'checkout', state: 'active', legacySpecQuarantine: true, tests: [] }],
        });
        await writer.setPolicy(scope, 'recovery', {
            expectedVersion: 0, autoEntry: true, entryFlakyCount: 2, recoveryTarget: 5,
            actor: 'owner', reason: 'verify recovery',
        });
        await writer.toggleTest(scope, 'checkout', 'coupon', 'test-one', {
            expectedVersion: 0,
            state: 'quarantined',
            signature: 'known coupon',
            actor: 'owner',
            reason: 'unstable coupon',
        });
        expect(await reader.flows('org', 'env', 10, 0)).toMatchObject({
            total: 3,
            items: [
                { health: { quarantinedCount: 1 } },
                { health: { quarantinedCount: 1 } },
                { health: { totalSpecs: 0 } },
            ],
        });
        expect(await reader.summary('org', 'env')).toEqual({
            totalSpecs: 1,
            quarantinedCount: 1,
            unmappedCount: 0,
        });
        expect(
            await reader.specVersion('org', 'env', 'repo', 'checkout', 'retry'),
        ).toEqual({ version: 1, replayed: true });
        expect(await reader.specs('org', 'env', 10, 0)).toMatchObject({
            total: 1,
            items: [
                {
                    state: 'quarantined', recoveryTarget: 5,
                    version: 1,
                    flows: [{ name: 'A' }, { name: 'B' }],
                },
            ],
        });
        expect(await reader.specs('org', 'env', 10, 0)).toMatchObject({
            items: [
                {
                    tests: [
                        {
                            title: 'coupon',
                            state: 'quarantined',
                            signature: 'known coupon',
                            version: 1,
                        },
                    ],
                },
            ],
        });
        expect(
            await reader.testVersion(
                'org',
                'env',
                'repo',
                'checkout',
                'coupon',
                'test-one',
                'manual',
            ),
        ).toEqual({ version: 1, replayed: true });
        expect(
            await reader.events('org', 'env', 'repo', 'checkout', 10, 0),
        ).toMatchObject({
            total: 2,
            items: [
                { eventKey: 'manual:test-one', title: 'coupon', actor: 'owner', reason: 'unstable coupon' },
                { eventKey: 'manual:retry', title: null, actor: 'owner', reason: 'flaky' },
            ],
        });
        await handler.handle({
            ...command, requestId: randomUUID(),
            mutation: { kind: 'toggleTest', title: 'coupon', state: 'active',
                repositoryId: 'repo', spec: 'checkout', expectedVersion: 1, reason: 'Manual release' },
        });
        const reloaded = new PgSuiteFlowsStore(db);
        expect(await reloaded.specs('org', 'env', 10, 0)).toMatchObject({
            items: [{ repositoryId: 'repo', spec: 'checkout', state: 'active', tests: [{ title: 'coupon', state: 'active', signature: null, version: 2, policy: 'automatic', reason: 'Manual release' }] }],
        });
        expect(await reloaded.summary('org', 'env')).toEqual({ totalSpecs: 1, quarantinedCount: 0, unmappedCount: 0 });
        await pool.query(
            `INSERT INTO runtime.runtime_suite_runs (suite_run_id,organization_id,environment_id,repository_id,mode,state,main_sha,requested_at) VALUES ('run','org','env','repo','ci','passed','head',now())`,
        );
        await pool.query(
            `INSERT INTO runtime.runtime_suite_results (suite_run_id,phase,spec,organization_id,shard,status) VALUES ('run','shard','unmapped','org',0,'failed')`,
        );
        await pool.query(
            `INSERT INTO runtime.runtime_suite_main_observations(suite_run_id,organization_id,environment_id,main_sha,suite_digest,spec,status,source,observed_at) VALUES ('run','org','env','head','digest','unmapped','passed','main',now()+interval '1 second')`,
        );
        expect(await reader.specs('org', 'env', 1, 1)).toMatchObject({
            total: 2,
            items: [{ spec: 'unmapped', flows: [], lastStatus: 'passed' }],
        });
        expect(await reader.summary('org', 'env')).toMatchObject({
            totalSpecs: 2,
            unmappedCount: 1,
        });
        expect(await reader.flows('other', 'env', 10, 0)).toEqual({
            total: 0,
            items: [],
        });
    });
});
