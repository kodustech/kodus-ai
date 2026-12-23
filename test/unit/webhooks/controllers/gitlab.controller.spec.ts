import { GitlabController } from '../../../../apps/webhooks/src/controllers/gitlab.controller';
import { EnqueueWebhookUseCase } from '@libs/platform/application/use-cases/webhook/enqueue-webhook.use-case';
import { Request, Response } from 'express';
import { HttpStatus } from '@nestjs/common';

describe('GitlabController', () => {
    let controller: GitlabController;
    let enqueueWebhookUseCase: jest.Mocked<EnqueueWebhookUseCase>;
    let mockRequest: Partial<Request>;
    let mockResponse: Partial<Response>;

    beforeEach(() => {
        enqueueWebhookUseCase = {
            execute: jest.fn().mockResolvedValue(undefined),
        } as any;

        controller = new GitlabController(enqueueWebhookUseCase, {
            query: jest.fn(),
        });

        mockResponse = {
            status: jest.fn().mockReturnThis(),
            send: jest.fn().mockReturnThis(),
        };
    });

    describe('supported events', () => {
        it('should enqueue "Merge Request Hook" event', async () => {
            mockRequest = {
                headers: { 'x-gitlab-event': 'Merge Request Hook' },
                body: {
                    object_kind: 'merge_request',
                    object_attributes: { iid: 1 },
                },
            };

            controller.handleWebhook(
                mockRequest as Request,
                mockResponse as Response,
            );

            expect(mockResponse.status).toHaveBeenCalledWith(HttpStatus.OK);
            expect(mockResponse.send).toHaveBeenCalledWith('Webhook received');

            await new Promise((resolve) => setImmediate(resolve));

            expect(enqueueWebhookUseCase.execute).toHaveBeenCalledWith({
                platformType: 'GITLAB',
                signature: null,
                event: 'Merge Request Hook',
                payload: {
                    object_kind: 'merge_request',
                    object_attributes: { iid: 1 },
                },
            });
        });

        it('should enqueue "Push Hook" event (a default-branch push sets a Runtime environment up again)', async () => {
            const payload = {
                object_kind: 'push',
                project: { id: 7, default_branch: 'main' },
                ref: 'refs/heads/main',
                after: 'a'.repeat(40),
            };
            mockRequest = {
                headers: { 'x-gitlab-event': 'Push Hook' },
                body: payload,
            };

            controller.handleWebhook(
                mockRequest as Request,
                mockResponse as Response,
            );

            expect(mockResponse.send).toHaveBeenCalledWith('Webhook received');

            await new Promise((resolve) => setImmediate(resolve));

            expect(enqueueWebhookUseCase.execute).toHaveBeenCalledWith({
                platformType: 'GITLAB',
                signature: null,
                event: 'Push Hook',
                payload,
            });
        });

        it('should enqueue "Note Hook" event', async () => {
            mockRequest = {
                headers: { 'x-gitlab-event': 'Note Hook' },
                body: {
                    object_kind: 'note',
                    object_attributes: { note: '@kody review' },
                },
            };

            controller.handleWebhook(
                mockRequest as Request,
                mockResponse as Response,
            );

            expect(mockResponse.status).toHaveBeenCalledWith(HttpStatus.OK);
            expect(mockResponse.send).toHaveBeenCalledWith('Webhook received');

            await new Promise((resolve) => setImmediate(resolve));

            expect(enqueueWebhookUseCase.execute).toHaveBeenCalledWith({
                platformType: 'GITLAB',
                signature: null,
                event: 'Note Hook',
                payload: {
                    object_kind: 'note',
                    object_attributes: { note: '@kody review' },
                },
            });
        });
    });

    describe('unsupported events - should NOT enqueue', () => {
        it('should ignore "Pipeline Hook" event', async () => {
            mockRequest = {
                headers: { 'x-gitlab-event': 'Pipeline Hook' },
                body: { object_kind: 'pipeline' },
            };

            controller.handleWebhook(
                mockRequest as Request,
                mockResponse as Response,
            );

            expect(mockResponse.status).toHaveBeenCalledWith(HttpStatus.OK);
            expect(mockResponse.send).toHaveBeenCalledWith(
                'Webhook ignored (event not supported)',
            );

            await new Promise((resolve) => setImmediate(resolve));

            expect(enqueueWebhookUseCase.execute).not.toHaveBeenCalled();
        });
    });
});
