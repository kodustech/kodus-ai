import { HttpStatus, UnauthorizedException } from '@nestjs/common';

import { WorkflowQueueController } from '../workflow-queue.controller';

describe('WorkflowQueueController.getMetrics', () => {
    const sampleMetrics = {
        queueSize: 2,
        processingCount: 1,
        completedToday: 5,
        failedToday: 0,
        averageProcessingTime: 420,
        successRate: 100,
        byStatus: {
            PENDING: 2,
            PROCESSING: 1,
            COMPLETED: 5,
        },
    };

    const build = (request: Record<string, unknown> | undefined) => {
        const jobStatusService = {
            getJobStatus: jest.fn(),
            getJobDetail: jest.fn(),
            getMetrics: jest.fn().mockResolvedValue(sampleMetrics),
        };
        const controller = new WorkflowQueueController(
            jobStatusService as any,
            request as any,
        );
        return { controller, jobStatusService };
    };

    it("passes the caller's organization uuid to jobStatusService.getMetrics", async () => {
        const { controller, jobStatusService } = build({
            user: { organization: { uuid: 'org-1' } },
        });

        await expect(controller.getMetrics()).resolves.toEqual({
            status: HttpStatus.OK,
            data: sampleMetrics,
        });
        expect(jobStatusService.getMetrics).toHaveBeenCalledTimes(1);
        expect(jobStatusService.getMetrics).toHaveBeenCalledWith('org-1');
    });

    it('trims surrounding whitespace on the organization uuid before querying metrics', async () => {
        const { controller, jobStatusService } = build({
            user: { organization: { uuid: '  org-2  ' } },
        });

        await expect(controller.getMetrics()).resolves.toEqual({
            status: HttpStatus.OK,
            data: sampleMetrics,
        });
        expect(jobStatusService.getMetrics).toHaveBeenCalledWith('org-2');
    });

    it.each([
        ['missing request', undefined],
        ['missing user', {}],
        ['missing organization', { user: {} }],
        ['missing organization uuid', { user: { organization: {} } }],
        ['empty organization uuid', { user: { organization: { uuid: '' } } }],
        [
            'whitespace organization uuid',
            { user: { organization: { uuid: '   ' } } },
        ],
    ])(
        'throws UnauthorizedException when caller context has %s',
        async (_label, req) => {
            const { controller, jobStatusService } = build(req);

            await expect(controller.getMetrics()).rejects.toThrow(
                new UnauthorizedException(
                    'Authenticated organization not found',
                ),
            );
            expect(jobStatusService.getMetrics).not.toHaveBeenCalled();
        },
    );
});
