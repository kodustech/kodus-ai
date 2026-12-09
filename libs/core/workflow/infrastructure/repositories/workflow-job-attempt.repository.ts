import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';

import {
    IWorkflowJobAttemptRecorder,
    WorkflowJobAttemptStart,
} from '@libs/core/workflow/domain/contracts/workflow-job-attempt.contract';

import { WorkflowJobAttemptModel } from './schemas/workflow-job-attempt.model';

@Injectable()
export class WorkflowJobAttemptRepository implements IWorkflowJobAttemptRecorder {
    constructor(
        @InjectRepository(WorkflowJobAttemptModel)
        private readonly repository: Repository<WorkflowJobAttemptModel>,
    ) {}

    async start(attempt: WorkflowJobAttemptStart): Promise<void> {
        await this.repository.insert({
            uuid: attempt.uuid,
            jobId: attempt.jobId,
            organizationId: attempt.organizationId ?? null,
            workflowType: attempt.workflowType,
            executorId: attempt.executorId,
        });
    }

    async settle(attemptId: string): Promise<void> {
        await this.repository.update(
            { uuid: attemptId, settledAt: IsNull() },
            { settledAt: new Date() },
        );
    }
}
