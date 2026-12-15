import type { MigrationInterface, QueryRunner } from 'typeorm';

export class IndexRuntimeGitSource2026121500000002 implements MigrationInterface {
    name = 'IndexRuntimeGitSource2026121500000002';

    transaction = false;

    async up(queryRunner: QueryRunner): Promise<void> {
        // An interrupted concurrent build leaves an invalid index. Only inspect the
        // target table on this connection's search path, including in isolated schemas.
        const invalid = await queryRunner.query(`
            SELECT 1 FROM pg_index
             WHERE indrelid = 'runtime_environments'::regclass
               AND indexrelid = to_regclass('runtime_git_source_branch_idx')
               AND NOT indisvalid
        `);
        if (invalid.length) await this.down(queryRunner);
        await queryRunner.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS runtime_git_source_branch_idx
            ON runtime_environments ((submitted_recipe -> 'gitSource' ->> 'repositoryId'),
                                     (submitted_recipe -> 'gitSource' ->> 'branch'))
            WHERE submitted_recipe -> 'gitSource' ->> 'repositoryId' IS NOT NULL`);
    }

    async down(queryRunner: QueryRunner): Promise<void> {
        // TypeORM honors transaction=false on up, but undoLastMigration starts
        // a transaction in "each" mode. PostgreSQL forbids CONCURRENTLY there.
        await queryRunner.query(queryRunner.isTransactionActive
            ? 'DROP INDEX IF EXISTS runtime_git_source_branch_idx'
            : 'DROP INDEX CONCURRENTLY IF EXISTS runtime_git_source_branch_idx');
    }
}
