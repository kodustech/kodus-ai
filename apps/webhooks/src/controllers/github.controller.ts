import { createLogger } from '@libs/core/log/logger';
import { Controller, HttpStatus, Post, Req, Res } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';
import { Request, Response } from 'express';

import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { Public } from '@libs/identity/infrastructure/adapters/services/auth/public.decorator';
import { EnqueueWebhookUseCase } from '@libs/platform/application/use-cases/webhook/enqueue-webhook.use-case';
import { defaultBranchPushOf } from '@libs/platform/infrastructure/webhooks/github/default-branch-push';
import { isMergeQueuePush } from '@libs/platform/infrastructure/webhooks/github/merge-queue-ref';
import { isNewRepositoryEvent } from '@libs/platform/infrastructure/webhooks/github/new-repository-event';
import { isCurrentApproval, requestedReviewerOf } from '@libs/platform/infrastructure/webhooks/github/review-request';
import { readWebhookSignature } from '@libs/common/utils/webhooks/webhookSignature';

@Public()
@Controller('github')
export class GithubController {
    private readonly logger = createLogger(GithubController.name);

    constructor(
        private readonly enqueueWebhookUseCase: EnqueueWebhookUseCase,
        @InjectDataSource() private readonly db?: Pick<DataSource, 'query'>,
    ) {}

    private async isConfiguredBranch(
        branch: string | undefined,
        payload: { repository?: { id: number | string; full_name: string } },
    ): Promise<boolean> {
        if (!branch) return true;
        if (!this.db || !payload.repository) return false;
        const rows = await this.db.query(
            `SELECT 1 FROM runtime_environments
             WHERE submitted_recipe -> 'gitSource' ->> 'repositoryId' = $1
               AND submitted_recipe -> 'gitSource' ->> 'repositoryName' = $2
               AND submitted_recipe -> 'gitSource' ->> 'branch' = $3
             LIMIT 1`,
            [
                String(payload.repository.id),
                payload.repository.full_name,
                branch,
            ],
        );
        return rows.length > 0;
    }

    @Post('/webhook')
    handleWebhook(@Req() req: Request, @Res() res: Response) {
        const event = req.headers['x-github-event'] as string;
        const payload = req.body as any;

        // Filter unsupported events before enqueueing
        const supportedEvents = [
            'pull_request',
            'issue_comment',
            'pull_request_review_comment',
            'pull_request_review',
            'pull_request_review_thread',
            'push',
        ];
        // Only a configured source can admit another branch. Check it after
        // acknowledging delivery. The worker still verifies org, team and Git head.
        const candidate =
            event === 'push' &&
            !isMergeQueuePush(event, payload) &&
            !defaultBranchPushOf(event, payload);
        const branch =
            candidate && payload?.repository?.id && payload.repository.full_name
                ? defaultBranchPushOf(event, payload, true)?.branch
                : undefined;
        if (
            !isNewRepositoryEvent(event, payload) &&
            (!supportedEvents.includes(event) ||
                (event === 'pull_request_review' && !isCurrentApproval(payload)) ||
                // A resolved thread can be what an approval waits for.
                (event === 'pull_request_review_thread' &&
                    payload?.action !== 'resolved') ||
                (candidate && !branch))
        ) {
            return res
                .status(HttpStatus.OK)
                .send('Webhook ignored (event not supported)');
        }

        // For pull_request events, filter unsupported actions
        if (event === 'pull_request') {
            const allowedActions = [
                'opened',
                'synchronize',
                'closed',
                'reopened',
                'ready_for_review',
                // Label conditions of auto-approval.
                'labeled',
                'unlabeled',
            ];
            // A review request is worth a job only when it names an
            // account: the worker then checks whether that account is Kody.
            if (
                !allowedActions.includes(payload?.action) &&
                !requestedReviewerOf(event, payload)
            ) {
                return res
                    .status(HttpStatus.OK)
                    .send('Webhook ignored (action not supported)');
            }
        }

        // Responde imediatamente (não bloqueia a request aguardando persistência/fila)
        res.status(HttpStatus.OK).send('Webhook received');

        const signature = readWebhookSignature(
            PlatformType.GITHUB,
            req.headers,
            (req as Request & { rawBody?: Buffer }).rawBody,
        );

        setImmediate(() => {
            void this.isConfiguredBranch(branch, payload)
                .then(async (allowed) => {
                    if (!allowed) return;
                    await this.enqueueWebhookUseCase.execute({
                        platformType: PlatformType.GITHUB,
                        event,
                        signature,
                        payload,
                    });
                    this.logger.log({
                        message: `Webhook enqueued, ${event}`,
                        context: GithubController.name,
                        metadata: {
                            event,
                            action: payload?.action,
                            commentId: payload?.comment?.id,
                            deliveryId: req.headers['x-github-delivery'],
                            installationId: payload?.installation?.id,
                            repository: payload?.repository?.name,
                        },
                    });
                })
                .catch((error) => {
                    this.logger.error({
                        message: 'Error enqueuing webhook',
                        context: GithubController.name,
                        error,
                        metadata: {
                            event,
                            platformType: PlatformType.GITHUB,
                        },
                    });
                });
        });
    }
}
