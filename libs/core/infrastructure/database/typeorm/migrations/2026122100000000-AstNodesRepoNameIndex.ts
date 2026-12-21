import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The code review's graph baseline looks base nodes up by name
 * (AstGraphRepository.exportNamedNodesJsonString).
 */
export class AstNodesRepoNameIndex2026122100000000 implements MigrationInterface {
    name = 'AstNodesRepoNameIndex2026122100000000';

    transaction = false;

    async up(queryRunner: QueryRunner): Promise<void> {
        // An interrupted concurrent build leaves an invalid index. Only inspect the
        // target table on this connection's search path, including in isolated schemas.
        const invalid = await queryRunner.query(`
            SELECT 1 FROM pg_index
             WHERE indrelid = 'ast_nodes'::regclass
               AND indexrelid = to_regclass('idx_ast_nodes_repo_name')
               AND NOT indisvalid
        `);
        if (invalid.length) await this.down(queryRunner);
        await queryRunner.query(
            `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ast_nodes_repo_name ON ast_nodes (repo_id, name)`,
        );
    }

    async down(queryRunner: QueryRunner): Promise<void> {
        // TypeORM honors transaction=false on up, but undoLastMigration starts
        // a transaction in "each" mode. PostgreSQL forbids CONCURRENTLY there.
        await queryRunner.query(
            queryRunner.isTransactionActive
                ? 'DROP INDEX IF EXISTS idx_ast_nodes_repo_name'
                : 'DROP INDEX CONCURRENTLY IF EXISTS idx_ast_nodes_repo_name',
        );
    }
}
