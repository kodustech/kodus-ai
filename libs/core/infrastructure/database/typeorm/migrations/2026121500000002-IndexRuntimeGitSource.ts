import type { MigrationInterface, QueryRunner } from 'typeorm';

export class IndexRuntimeGitSource2026121500000002 implements MigrationInterface {
    name = 'IndexRuntimeGitSource2026121500000002';

    async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS runtime_git_source_branch_idx
            ON runtime_environments ((submitted_recipe -> 'gitSource' ->> 'repositoryId'),
                                     (submitted_recipe -> 'gitSource' ->> 'branch'))
            WHERE submitted_recipe -> 'gitSource' ->> 'repositoryId' IS NOT NULL`);
    }

    async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query('DROP INDEX IF EXISTS runtime_git_source_branch_idx');
    }
}
