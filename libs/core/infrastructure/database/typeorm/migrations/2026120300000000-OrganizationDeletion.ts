import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Self-serve organization deletion (#837).
 *
 *   organization_deletions            one row per deletion, no FK to the
 *                                     organization so it outlives it: the
 *                                     guards' marker, the runner's state and
 *                                     then the receipt
 *   organization_deletion_recipients  the completion email's recipient, the
 *                                     only personal data of a deletion; gone
 *                                     once the email is sent
 *   workflow_job_attempts             one row per execution of a workflow
 *                                     job, settled when the processor's own
 *                                     promise settles; the deletion waits on
 *                                     it before purging
 *
 * All three tables are new and empty, so their indexes are built inside the
 * migration's transaction.
 */
export class OrganizationDeletion2026120300000000 implements MigrationInterface {
    name = 'OrganizationDeletion2026120300000000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            CREATE TABLE "kodus_workflow"."workflow_job_attempts" (
                "uuid" uuid NOT NULL,
                "jobId" uuid NOT NULL,
                "organizationId" character varying(255),
                "workflowType" character varying(64) NOT NULL,
                "executorId" character varying(512) NOT NULL,
                "startedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
                "settledAt" TIMESTAMP WITH TIME ZONE,
                CONSTRAINT "PK_023e97912bef632b2482e13d95b" PRIMARY KEY ("uuid")
            )
        `);
        await queryRunner.query(`
            CREATE INDEX "IDX_workflow_job_attempts_unsettled_started" ON "kodus_workflow"."workflow_job_attempts" ("startedAt")
            WHERE "settledAt" IS NULL
        `);
        await queryRunner.query(`
            CREATE INDEX "IDX_workflow_job_attempts_unsettled_org" ON "kodus_workflow"."workflow_job_attempts" ("organizationId")
            WHERE "settledAt" IS NULL
        `);
        await queryRunner.query(`
            CREATE INDEX "IDX_workflow_job_attempts_job" ON "kodus_workflow"."workflow_job_attempts" ("jobId")
        `);
        await queryRunner.query(`
            ALTER TABLE "kodus_workflow"."workflow_job_attempts"
            ADD CONSTRAINT "FK_dddc4f99979ce4be5f97d3d2d66" FOREIGN KEY ("jobId") REFERENCES "kodus_workflow"."workflow_jobs"("uuid") ON DELETE CASCADE ON UPDATE NO ACTION
        `);
        await queryRunner.query(`
            CREATE TABLE "organization_deletions" (
                "uuid" uuid NOT NULL DEFAULT uuid_generate_v4(),
                "createdAt" TIMESTAMP NOT NULL DEFAULT ('now'::text)::timestamp(6) with time zone,
                "updatedAt" TIMESTAMP NOT NULL DEFAULT ('now'::text)::timestamp(6) with time zone,
                "organizationId" uuid NOT NULL,
                "requestedByUserId" uuid,
                "status" character varying(16) NOT NULL DEFAULT 'requested',
                "fencedAt" TIMESTAMP WITH TIME ZONE,
                "steps" jsonb NOT NULL DEFAULT '{}',
                "report" jsonb NOT NULL DEFAULT '{}',
                "nextAttemptAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
                "leaseOwner" character varying(255),
                "leaseUntil" TIMESTAMP WITH TIME ZONE,
                "completedAt" TIMESTAMP WITH TIME ZONE,
                CONSTRAINT "PK_ab2530ade1eba439caed3c7b99e" PRIMARY KEY ("uuid")
            )
        `);
        await queryRunner.query(`
            CREATE INDEX "IDX_organization_deletions_due" ON "organization_deletions" ("status", "nextAttemptAt")
        `);
        await queryRunner.query(`
            CREATE UNIQUE INDEX "UQ_organization_deletions_organization_id" ON "organization_deletions" ("organizationId")
        `);
        await queryRunner.query(`
            CREATE TABLE "organization_deletion_recipients" (
                "deletionId" uuid NOT NULL,
                "email" character varying(320) NOT NULL,
                "organizationName" character varying(255) NOT NULL,
                "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
                "expiresAt" TIMESTAMP WITH TIME ZONE NOT NULL,
                CONSTRAINT "PK_9813896c830139d5f76c04b138f" PRIMARY KEY ("deletionId")
            )
        `);
        await queryRunner.query(`
            ALTER TABLE "organization_deletion_recipients"
            ADD CONSTRAINT "FK_9813896c830139d5f76c04b138f" FOREIGN KEY ("deletionId") REFERENCES "organization_deletions"("uuid") ON DELETE CASCADE ON UPDATE NO ACTION
        `);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            DROP TABLE IF EXISTS "organization_deletion_recipients"
        `);
        await queryRunner.query(`
            DROP TABLE IF EXISTS "organization_deletions"
        `);
        await queryRunner.query(`
            DROP TABLE IF EXISTS "kodus_workflow"."workflow_job_attempts"
        `);
    }
}
