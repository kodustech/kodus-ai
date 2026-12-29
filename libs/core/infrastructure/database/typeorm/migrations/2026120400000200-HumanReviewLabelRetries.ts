import { MigrationInterface, QueryRunner } from 'typeorm';

export class HumanReviewLabelRetries2026120400000200 implements MigrationInterface {
    async up(runner: QueryRunner) {
        await runner.query(`ALTER TABLE kodus_workflow.human_review_labels
            ADD COLUMN IF NOT EXISTS failures integer NOT NULL DEFAULT 0,
            ADD COLUMN IF NOT EXISTS dismissed jsonb`);
    }

    async down(runner: QueryRunner) {
        await runner.query(`ALTER TABLE kodus_workflow.human_review_labels DROP COLUMN IF EXISTS failures, DROP COLUMN IF EXISTS dismissed`);
    }
}
