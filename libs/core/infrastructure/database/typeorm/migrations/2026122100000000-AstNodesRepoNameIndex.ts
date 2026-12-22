import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The code review's graph baseline looks base nodes up by name
 * (AstGraphRepository.exportNamedNodesJsonString).
 */
export class AstNodesRepoNameIndex2026122100000000 implements MigrationInterface {
    name = 'AstNodesRepoNameIndex2026122100000000';

    transaction = false;

    async up(queryRunner: QueryRunner): Promise<void> {
        // A role-level statement_timeout would cancel the build while it waits
        // behind an open graph write, leaving an invalid index and failing the
        // deploy. lock_timeout bounds that wait too: the concurrent drop and
        // build wait for every older transaction (a long graph publish), and
        // a 30s limit failed the deploy whenever one was open longer. The
        // wait does not block writes to ast_nodes.
        await queryRunner.query(`SET statement_timeout = 0`);
        await queryRunner.query(`SET lock_timeout = 0`);
        // An interrupted concurrent build leaves an invalid index. Only inspect the
        // target table on this connection's search path, including in isolated schemas.
        const invalid = await queryRunner.query(`
            SELECT 1 FROM pg_index
             WHERE indrelid = 'ast_nodes'::regclass
               AND indexrelid = to_regclass('idx_ast_nodes_repo_name')
               AND NOT indisvalid
        `);
        if (invalid.length)
            await queryRunner.query(
                'DROP INDEX CONCURRENTLY IF EXISTS idx_ast_nodes_repo_name',
            );
        await queryRunner.query(
            `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ast_nodes_repo_name ON ast_nodes (repo_id, name)`,
        );
    }

    async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`SET statement_timeout = 0`);
        await queryRunner.query(`SET lock_timeout = '30s'`);
        // TypeORM honors transaction=false on up, but undoLastMigration starts
        // a transaction in "each" mode. PostgreSQL forbids CONCURRENTLY there.
        await queryRunner.query(
            queryRunner.isTransactionActive
                ? 'DROP INDEX IF EXISTS idx_ast_nodes_repo_name'
                : 'DROP INDEX CONCURRENTLY IF EXISTS idx_ast_nodes_repo_name',
        );
    }
}
