import { MigrationInterface, QueryRunner } from 'typeorm';

export class HumanReviewLabels2026120400000100 implements MigrationInterface {
    async up(runner: QueryRunner) {
        await runner.query(`CREATE TABLE IF NOT EXISTS kodus_workflow.human_review_labels (
            key text PRIMARY KEY, target jsonb NOT NULL, managed text, revision uuid NOT NULL DEFAULT gen_random_uuid(),
            next_check timestamptz NOT NULL DEFAULT now()
        )`);
        await runner.query(
            'CREATE INDEX IF NOT EXISTS human_review_labels_due ON kodus_workflow.human_review_labels(next_check)',
        );
    }

    async down(runner: QueryRunner) {
        await runner.query(
            'DROP TABLE IF EXISTS kodus_workflow.human_review_labels',
        );
    }
}
