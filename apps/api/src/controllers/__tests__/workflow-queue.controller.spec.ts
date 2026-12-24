import { WorkflowQueueController } from '../workflow-queue.controller';

describe('WorkflowQueueController', () => {
    const build = (job: Record<string, unknown> | null) => {
        const jobStatusService = {
            getJobStatus: jest.fn().mockResolvedValue(job),
            getJobDetail: jest
                .fn()
                .mockResolvedValue(job ? { job, executionHistory: [] } : null),
        };
        const controller = new WorkflowQueueController(
            jobStatusService as any,
            { user: { organization: { uuid: 'org-1' } } } as any,
        );
        return controller;
    };

    it("answers a job of the caller's organization", async () => {
        const controller = build({
            id: 'job-1',
            organizationAndTeamData: { organizationId: 'org-1' },
        });

        await expect(controller.getJobStatus('job-1')).resolves.toMatchObject({
            status: 200,
        });
        await expect(controller.getJobDetail('job-1')).resolves.toMatchObject({
            status: 200,
        });
    });

    it("answers another organization's job like an unknown one", async () => {
        const controller = build({
            id: 'job-1',
            organizationAndTeamData: { organizationId: 'org-2' },
        });

        await expect(controller.getJobStatus('job-1')).resolves.toEqual({
            status: 404,
            message: 'Job not found',
        });
        await expect(controller.getJobDetail('job-1')).resolves.toEqual({
            status: 404,
            message: 'Job not found',
        });
    });

    it("counts the queue of the caller's organization only", async () => {
        const jobStatusService = {
            getMetrics: jest.fn().mockResolvedValue({ queueSize: 1 }),
        };
        const controller = new WorkflowQueueController(
            jobStatusService as any,
            { user: { organization: { uuid: 'org-1' } } } as any,
        );

        await expect(controller.getMetrics()).resolves.toEqual({
            status: 200,
            data: { queueSize: 1 },
        });
        expect(jobStatusService.getMetrics).toHaveBeenCalledWith('org-1');
    });

    it('answers no counts without an organization', async () => {
        const jobStatusService = { getMetrics: jest.fn() };
        const controller = new WorkflowQueueController(
            jobStatusService as any,
            { user: {} } as any,
        );

        await expect(controller.getMetrics()).resolves.toMatchObject({
            status: 404,
        });
        expect(jobStatusService.getMetrics).not.toHaveBeenCalled();
    });
});
