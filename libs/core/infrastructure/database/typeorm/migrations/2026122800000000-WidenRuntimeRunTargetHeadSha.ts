import type { MigrationInterface, QueryRunner } from 'typeorm';

/** The head commit of a SHA-256 repository has 64 characters. Widening a varchar changes the catalog only: no row is rewritten. */
export class WidenRuntimeRunTargetHeadSha2026122800000000 implements MigrationInterface {
    name = 'WidenRuntimeRunTargetHeadSha2026122800000000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(
            `ALTER TABLE "runtime_run_targets" ALTER COLUMN "head_sha" TYPE character varying(64)`,
        );
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        // A kept SHA-256 head does not fit 40 characters: the column stays wide, which the older code reads the same.
        const wide = await queryRunner.query(
            `SELECT 1 FROM "runtime_run_targets" WHERE length("head_sha") > 40 LIMIT 1`,
        );
        if (wide.length) return;
        await queryRunner.query(
            `ALTER TABLE "runtime_run_targets" ALTER COLUMN "head_sha" TYPE character varying(40)`,
        );
    }
}
