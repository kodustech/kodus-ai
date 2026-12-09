import { Pool } from 'pg';

import { PgEnvironmentSetupReader } from '../infrastructure/pg-runtime-readers';
import { PgTemplateSetupReader } from '../infrastructure/pg-template-setup.reader';

// Opt-in: RUNTIME_IT_DATABASE_URL. The tables are the columns the reader reads (runtime-schema.ts owns the real ones).
const url = process.env.RUNTIME_IT_DATABASE_URL ?? '';
const skip = !url || process.env.SKIP_INTEGRATION === 'true';

(skip ? describe.skip : describe)('PgTemplateSetupReader (real Postgres)', () => {
    const db = `template_setup_it_${process.pid}`;
    let pool: Pool;

    beforeAll(async () => {
        const admin = new Pool({ connectionString: url, max: 1 });
        await admin.query(`CREATE DATABASE ${db}`);
        await admin.end();
        pool = new Pool({ connectionString: url.replace(/\/[^/]*$/, `/${db}`), max: 1 });
        await pool.query(`CREATE SCHEMA runtime;
            CREATE TABLE runtime.runtime_env_templates (org_id text, environment_id text, pool_id text, fingerprint text, state text, setup_key text, setup_requested_at timestamptz);
            CREATE TABLE runtime.runtime_template_setups (setup_key text PRIMARY KEY, organization_id text, environment_id text, state text, record jsonb, updated_at timestamptz)`);
    });

    afterAll(async () => {
        await pool?.end();
        const admin = new Pool({ connectionString: url, max: 1 });
        await admin.query(`DROP DATABASE IF EXISTS ${db}`);
        await admin.end();
    });

    it('lists the building templates asked for in the last hour whose template setup record does not hold the key (the environment own record does not count)', async () => {
        const row = (env: string, state: string, key: string | null, ago: string) =>
            pool.query(`INSERT INTO runtime.runtime_env_templates VALUES ('org-a', $1, 'p', $1, $2, $3, now() - $4::interval)`, [env, state, key, ago]);
        await row('pending', 'building', 'template:org-a/pending:tpl-1', '5 minutes');
        await row('has-record', 'building', 'template:org-a/has-record:tpl-1', '5 minutes');
        await row('old', 'building', 'template:org-a/old:tpl-1', '2 hours');
        await row('no-key', 'building', null, '5 minutes');
        await row('ready', 'ready', 'template:org-a/ready:tpl-1', '5 minutes');
        await pool.query(`INSERT INTO runtime.runtime_template_setups VALUES ('template:org-a/has-record:tpl-1', 'org-a', 'has-record')`);
        // An environment's own record that carries the key is not a template setup record: the build is still pending.
        await pool.query(`CREATE TABLE runtime.runtime_environment_setups (environment_id text PRIMARY KEY, organization_id text, setup_key text)`);
        await pool.query(`INSERT INTO runtime.runtime_environment_setups VALUES ('pending', 'org-a', 'template:org-a/pending:tpl-1')`);
        expect(await new PgTemplateSetupReader(pool as any).pending(10)).toEqual([{ organizationId: 'org-a', environmentId: 'pending', key: 'template:org-a/pending:tpl-1' }]);
    });

    it("reads a template build's setup record by its command key, of that org and environment only (the setup a template setup token names)", async () => {
        const key = 'template:org-a/env-t:tpl-1';
        const record = { key, organizationId: 'org-a', environmentId: 'env-t', repositoryId: 'repo-1', state: 'setting_up' };
        await pool.query(`INSERT INTO runtime.runtime_template_setups VALUES ($1, 'org-a', 'env-t', 'setting_up', $2::jsonb, now())`, [key, JSON.stringify(record)]);
        const reader = new PgEnvironmentSetupReader(pool as any);
        expect(await reader.template('org-a', 'env-t', key)).toMatchObject({ key, state: 'setting_up' });
        expect(await reader.template('org-a', 'env-other', key)).toBeNull();
        expect(await reader.template('org-b', 'env-t', key)).toBeNull();
        // Not a template key of the org: never read there.
        expect(await reader.template('org-a', 'env-t', 'env-t:2026-12-08T01:26:31.101Z')).toBeNull();
    });
});
