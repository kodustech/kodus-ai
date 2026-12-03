import {
    Column,
    CreateDateColumn,
    Entity,
    Index,
    JoinColumn,
    ManyToOne,
    PrimaryColumn,
} from 'typeorm';

import type { WorkflowJobModel } from './workflow-job.model';

/**
 * One execution of a workflow job on one executor. `settledAt` is written
 * when the processor's own promise settles, not when the timeout race ends:
 * work that ignores the abort signal keeps running after its job is marked
 * FAILED, and only this row says when it stopped. A retry is its own row.
 */
@Entity({ name: 'workflow_job_attempts', schema: 'kodus_workflow' })
@Index('IDX_workflow_job_attempts_job', ['jobId'])
@Index('IDX_workflow_job_attempts_unsettled_org', ['organizationId'], {
    where: '"settledAt" IS NULL',
})
@Index('IDX_workflow_job_attempts_unsettled_started', ['startedAt'], {
    where: '"settledAt" IS NULL',
})
export class WorkflowJobAttemptModel {
    @PrimaryColumn({ type: 'uuid' })
    uuid: string;

    @Column({ type: 'uuid' })
    jobId: string;

    @ManyToOne('WorkflowJobModel', { onDelete: 'CASCADE' })
    @JoinColumn({ name: 'jobId', referencedColumnName: 'uuid' })
    job?: WorkflowJobModel;

    @Column({ type: 'varchar', length: 255, nullable: true })
    organizationId?: string | null;

    @Column({ type: 'varchar', length: 64 })
    workflowType: string;

    /** ECS task ARN on cloud, `host:pid` elsewhere. */
    @Column({ type: 'varchar', length: 512 })
    executorId: string;

    @CreateDateColumn({ type: 'timestamptz', default: () => 'now()' })
    startedAt: Date;

    @Column({ type: 'timestamptz', nullable: true })
    settledAt?: Date | null;
}
