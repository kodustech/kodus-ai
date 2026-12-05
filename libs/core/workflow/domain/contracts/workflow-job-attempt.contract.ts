export const WORKFLOW_JOB_ATTEMPT_RECORDER_TOKEN = Symbol.for(
    'WorkflowJobAttemptRecorder',
);

export interface WorkflowJobAttemptStart {
    uuid: string;
    jobId: string;
    organizationId?: string | null;
    workflowType: string;
    executorId: string;
}

/** Records each execution of a workflow job, and when its work really stopped. */
export interface IWorkflowJobAttemptRecorder {
    start(attempt: WorkflowJobAttemptStart): Promise<void>;
    settle(attemptId: string): Promise<void>;
}
