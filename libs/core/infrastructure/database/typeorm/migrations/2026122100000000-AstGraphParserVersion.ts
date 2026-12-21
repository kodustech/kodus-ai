import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Records the kodus-graph version of a repository's last full graph build.
 * A merge rebuilds the whole graph when it differs from the running version;
 * a graph built before this column (NULL) is rebuilt the same way.
 */
export class AstGraphParserVersion2026122100000000 implements MigrationInterface {
    name = 'AstGraphParserVersion2026122100000000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(
            `ALTER TABLE "repositories" ADD COLUMN IF NOT EXISTS "ast_graph_parser_version" text`,
        );
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(
            `ALTER TABLE "repositories" DROP COLUMN IF EXISTS "ast_graph_parser_version"`,
        );
    }
}
