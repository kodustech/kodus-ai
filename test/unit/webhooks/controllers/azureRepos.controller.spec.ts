import { AzureReposController } from '../../../../apps/webhooks/src/controllers/azureRepos.controller';
import { EnqueueWebhookUseCase } from '@libs/platform/application/use-cases/webhook/enqueue-webhook.use-case';
import { Request, Response } from 'express';
import { HttpStatus } from '@nestjs/common';

// Mock the validateWebhookToken function
jest.mock('@libs/common/utils/webhooks/webhookTokenCrypto', () => ({
    validateWebhookToken: jest.fn().mockReturnValue(true),
}));

import { validateWebhookToken } from '@libs/common/utils/webhooks/webhookTokenCrypto';
import {
    azureWebhookToken,
    deriveWebhookSecret,
} from '@libs/common/utils/webhooks/webhookSignature';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';

describe('AzureReposController', () => {
    let controller: AzureReposController;
    let enqueueWebhookUseCase: jest.Mocked<EnqueueWebhookUseCase>;
    let mockRequest: Partial<Request>;
    let mockResponse: Partial<Response>;

    beforeEach(() => {
        jest.clearAllMocks();
        (validateWebhookToken as jest.Mock).mockReturnValue(true);

        enqueueWebhookUseCase = {
            execute: jest.fn().mockResolvedValue(undefined),
        } as any;

        controller = new AzureReposController(enqueueWebhookUseCase);

        mockResponse = {
            status: jest.fn().mockReturnThis(),
            send: jest.fn().mockReturnThis(),
        };
    });

    describe('supported events', () => {
        it('should enqueue "git.pullrequest.created" event', async () => {
            mockRequest = {
                query: { token: 'valid-token' },
                body: {
                    eventType: 'git.pullrequest.created',
                    resource: { pullRequestId: 1 },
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
                platformType: 'AZURE_REPOS',
                signature: null,
                event: 'git.pullrequest.created',
                payload: {
                    eventType: 'git.pullrequest.created',
                    resource: { pullRequestId: 1 },
                },
            });
        });

        it('should enqueue "git.pullrequest.updated" event', async () => {
            mockRequest = {
                query: { token: 'valid-token' },
                body: {
                    eventType: 'git.pullrequest.updated',
                    resource: { pullRequestId: 1 },
                },
            };

            controller.handleWebhook(
                mockRequest as Request,
                mockResponse as Response,
            );

            await new Promise((resolve) => setImmediate(resolve));

            expect(enqueueWebhookUseCase.execute).toHaveBeenCalledWith({
                platformType: 'AZURE_REPOS',
                signature: null,
                event: 'git.pullrequest.updated',
                payload: {
                    eventType: 'git.pullrequest.updated',
                    resource: { pullRequestId: 1 },
                },
            });
        });

        it('should enqueue "git.pullrequest.merge.attempted" event', async () => {
            mockRequest = {
                query: { token: 'valid-token' },
                body: {
                    eventType: 'git.pullrequest.merge.attempted',
                    resource: { pullRequestId: 1 },
                },
            };

            controller.handleWebhook(
                mockRequest as Request,
                mockResponse as Response,
            );

            await new Promise((resolve) => setImmediate(resolve));

            expect(enqueueWebhookUseCase.execute).toHaveBeenCalled();
        });

        it('should enqueue "ms.vss-code.git-pullrequest-comment-event" event', async () => {
            mockRequest = {
                query: { token: 'valid-token' },
                body: {
                    eventType: 'ms.vss-code.git-pullrequest-comment-event',
                    resource: { comment: { content: '@kody review' } },
                },
            };

            controller.handleWebhook(
                mockRequest as Request,
                mockResponse as Response,
            );

            await new Promise((resolve) => setImmediate(resolve));

            expect(enqueueWebhookUseCase.execute).toHaveBeenCalledWith({
                platformType: 'AZURE_REPOS',
                signature: null,
                event: 'ms.vss-code.git-pullrequest-comment-event',
                payload: {
                    eventType: 'ms.vss-code.git-pullrequest-comment-event',
                    resource: { comment: { content: '@kody review' } },
                },
            });
        });
    });

    describe('unsupported events - should NOT enqueue', () => {
        it('should ignore "git.pullrequest.approved" event', async () => {
            mockRequest = {
                query: { token: 'valid-token' },
                body: {
                    eventType: 'git.pullrequest.approved',
                    resource: { pullRequestId: 1 },
                },
            };

            controller.handleWebhook(
                mockRequest as Request,
                mockResponse as Response,
            );

            expect(mockResponse.send).toHaveBeenCalledWith(
                'Webhook ignored (event not supported)',
            );

            await new Promise((resolve) => setImmediate(resolve));

            expect(enqueueWebhookUseCase.execute).not.toHaveBeenCalled();
        });
    });

    describe('validation', () => {
        it('should return 403 for invalid token', () => {
            (validateWebhookToken as jest.Mock).mockReturnValue(false);

            mockRequest = {
                query: { token: 'invalid-token' },
                body: {
                    eventType: 'git.pullrequest.created',
                    resource: {},
                },
            };

            controller.handleWebhook(
                mockRequest as Request,
                mockResponse as Response,
            );

            expect(mockResponse.status).toHaveBeenCalledWith(403);
            expect(mockResponse.send).toHaveBeenCalledWith('Unauthorized');
            expect(enqueueWebhookUseCase.execute).not.toHaveBeenCalled();
        });

        it('should return 400 for missing eventType', () => {
            mockRequest = {
                query: { token: 'valid-token' },
                body: { resource: {} },
            };

            controller.handleWebhook(
                mockRequest as Request,
                mockResponse as Response,
            );

            expect(mockResponse.status).toHaveBeenCalledWith(
                HttpStatus.BAD_REQUEST,
            );
            expect(mockResponse.send).toHaveBeenCalledWith(
                'Unrecognized event',
            );
            expect(enqueueWebhookUseCase.execute).not.toHaveBeenCalled();
        });
    });

    describe('the token in the subscription URL', () => {
        const previousRoot = process.env.CODE_MANAGEMENT_WEBHOOK_TOKEN;
        const scope = { organizationName: 'acme', repositoryId: 'repo-1' };

        beforeAll(() => {
            process.env.CODE_MANAGEMENT_WEBHOOK_TOKEN = 'root-webhook-token';
        });
        afterAll(() => {
            process.env.CODE_MANAGEMENT_WEBHOOK_TOKEN = previousRoot;
        });

        const send = async (token: string) => {
            controller.handleWebhook(
                {
                    query: { token },
                    body: { eventType: 'git.pullrequest.created' },
                } as any,
                mockResponse as Response,
            );
            await new Promise((resolve) => setImmediate(resolve));
        };

        it('hands a repository token issued here to the worker, which checks whose it is', async () => {
            (validateWebhookToken as jest.Mock).mockReturnValue(false);

            await send(azureWebhookToken(scope));

            expect(enqueueWebhookUseCase.execute).toHaveBeenCalledWith(
                expect.objectContaining({
                    signature: {
                        kind: 'token',
                        token: deriveWebhookSecret({
                            platformType: PlatformType.AZURE_REPOS,
                            host: 'acme',
                            repositoryId: 'repo-1',
                        }),
                    },
                }),
            );
        });

        it('sends the token used before without a signature', async () => {
            await send('legacy-token');

            expect(enqueueWebhookUseCase.execute).toHaveBeenCalledWith(
                expect.objectContaining({ signature: null }),
            );
        });

        it('refuses a token that is neither', async () => {
            (validateWebhookToken as jest.Mock).mockReturnValue(false);

            await send('unissued');

            expect(mockResponse.status).toHaveBeenCalledWith(403);
            expect(enqueueWebhookUseCase.execute).not.toHaveBeenCalled();
        });

        it.each([
            ['a made-up value', 'v2.abc123'],
            ['the prefix alone', 'v2.'],
            [
                'a made-up secret and tag',
                `v2.${'a'.repeat(64)}.${'b'.repeat(64)}`,
            ],
        ])(
            'refuses %s with the repository-token prefix, even when the other check would pass',
            async (_name, token) => {
                // The other check cannot be what lets it through.
                (validateWebhookToken as jest.Mock).mockReturnValue(true);

                await send(token);

                expect(mockResponse.status).toHaveBeenCalledWith(403);
                expect(mockResponse.send).toHaveBeenCalledWith('Unauthorized');
                expect(enqueueWebhookUseCase.execute).not.toHaveBeenCalled();
            },
        );
    });
});
