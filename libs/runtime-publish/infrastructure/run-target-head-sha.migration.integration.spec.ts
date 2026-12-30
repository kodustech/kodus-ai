import { randomUUID } from 'crypto';

import { Pool } from 'pg';
import { DataSource } from 'typeorm';

import { CreateRuntimeRunTargets2026103000000000 } from '@libs/core/infrastructure/database/typeorm/migrations/2026103000000000-CreateRuntimeRunTargets';
import { WidenRuntimeRunTargetHeadSha2026122800000000 } from '@libs/core/infrastructure/database/typeorm/migrations/2026122800000000-WidenRuntimeRunTargetHeadSha';

// Opt-in: runs against the Postgres RUNTIME_IT_DATABASE_URL names (locally
// postgres://runtime:runtime@localhost:5442/kodus_runtime_it), and skips when
// none is named, as in the backend CI suite, which starts no such database.
const url = process.env.RUNTIME_IT_DATABASE_URL ?? '';
const skip = !url || process.env.SKIP_INTEGRATION === 'true';
const schema = `it_target_head_${process.pid}_${Date.now()}`;

(skip ? describe.skip : describe)('runtime_run_targets head_sha migration (integration, real Postgres)', () => {
    let admin: Pool;
    let source: DataSource;
    const migration = new WidenRuntimeRunTargetHeadSha2026122800000000();

    const run = async (step: 'up' | 'down') => {
        const runner = source.createQueryRunner();
        try {
            await migration[step](runner);
        } finally {
            await runner.release();
        }
    };
    const record = (headSha: string) =>
        source.query(
            `INSERT INTO runtime_run_targets (run_id, attempt, organization_id, team_id, repository_id, repository_name, platform, pr_number, head_sha)
             VALUES ($1, 1, 'org-a', 'team-a', '42', 'shop', 'GITHUB', 7, $2)`,
            [randomUUID(), headSha],
        );
    const width = async (): Promise<number> => {
        const [row] = await source.query(
            `SELECT character_maximum_length AS n FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'runtime_run_targets' AND column_name = 'head_sha'`,
            [schema],
        );
        return row.n;
    };

    beforeAll(async () => {
        admin = new Pool({ connectionString: url, max: 1 });
        await admin.query(`CREATE SCHEMA "${schema}"`);
        // The product database has uuid-ossp; a throwaway schema gets the same name over the built-in generator.
        await admin.query(`CREATE FUNCTION "${schema}".uuid_generate_v4() RETURNS uuid LANGUAGE sql AS 'SELECT gen_random_uuid()'`);
        source = new DataSource({ type: 'postgres', url, extra: { options: `-c search_path=${schema}`, max: 2 }, entities: [], synchronize: false });
        await source.initialize();
        const runner = source.createQueryRunner();
        try {
            await new CreateRuntimeRunTargets2026103000000000().up(runner);
        } finally {
            await runner.release();
        }
    });

    afterAll(async () => {
        await source?.destroy();
        await admin?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        await admin?.end();
    });

    it('takes a SHA-256 head only after it ran, and goes back only while no such head is kept', async () => {
        await record('a'.repeat(40));
        await expect(record('b'.repeat(64))).rejects.toThrow('value too long');

        await run('up');
        expect(await width()).toBe(64);
        await run('down');
        expect(await width()).toBe(40);

        await run('up');
        await record('b'.repeat(64));
        await run('down');
        expect(await width()).toBe(64);
        const rows = await source.query(`SELECT head_sha FROM runtime_run_targets ORDER BY length(head_sha)`);
        expect(rows).toEqual([{ head_sha: 'a'.repeat(40) }, { head_sha: 'b'.repeat(64) }]);
    });
});
