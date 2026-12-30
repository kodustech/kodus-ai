import { createLogger } from '@libs/core/log/logger';
import { Controller, HttpStatus, Post, Req, Res } from '@nestjs/common';
import { Request, Response } from 'express';

import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { Public } from '@libs/identity/infrastructure/adapters/services/auth/public.decorator';
import { EnqueueWebhookUseCase } from '@libs/platform/application/use-cases/webhook/enqueue-webhook.use-case';
import { readWebhookSignature } from '@libs/common/utils/webhooks/webhookSignature';

@Public()
@Controller('bitbucket')
export class BitbucketController {
    private readonly logger = createLogger(BitbucketController.name);

    constructor(
        private readonly enqueueWebhookUseCase: EnqueueWebhookUseCase,
    ) {}

    @Post('/webhook')
    handleWebhook(@Req() req: Request, @Res() res: Response) {
        const event = req.headers['x-event-key'] as string;
        const payload = req.body as any;

        // Filter unsupported events before enqueueing
        const supportedEvents = [
            // cloud
            'pullrequest:created',
            'pullrequest:updated',
            'pullrequest:fulfilled',
            'pullrequest:rejected',
            'pullrequest:comment_created',
            // A resolved comment can be what an approval waits for.
            'pullrequest:comment_resolved',

            // data center
            'pr:opened',
            'pr:modified',
            'pr:reviewer:updated',
            'pr:comment:added',
            'pr:merged',
            'pr:declined',

            // Kody Runtime only (the handler drops them where it is off):
            // new commits on a Data Center PR, and pushes on either.
            'pr:from_ref_updated',
            'repo:push',
            'repo:refs_changed',
        ];
        if (!supportedEvents.includes(event)) {
            return res
                .status(HttpStatus.OK)
                .send('Webhook ignored (event not supported)');
        }

        res.status(HttpStatus.OK).send('Webhook received');

        const signature = readWebhookSignature(
            PlatformType.BITBUCKET,
            req.headers,
            (req as Request & { rawBody?: Buffer }).rawBody,
        );

        setImmediate(() => {
            // `repo:refs_changed` is Data Center's push; Cloud's is `repo:push`.
            const isDataCenterEvent =
                event.startsWith('pr:') || event === 'repo:refs_changed';

            void this.enqueueWebhookUseCase
                .execute({
                    platformType: PlatformType.BITBUCKET,
                    event,
                    signature,
                    payload: {
                        ...payload,
                        // Bitbucket Data Center sends the pull request under
                        // `pullRequest` (capital R), while Cloud sends `pullrequest`.
                        // Normalize once here so the mappers and the handler can rely
                        // on a single key.
                        // https://confluence.atlassian.com/bitbucketserver/event-payload-938025882.html
                        ...(isDataCenterEvent && payload?.pullRequest
                            ? { pullrequest: payload.pullRequest }
                            : {}),
                        isDataCenterEvent,
                    },
                })
                .then(() => {
                    this.logger.log({
                        message: `Webhook enqueued, ${event}`,
                        context: BitbucketController.name,
                        metadata: {
                            event,
                            installationId: payload?.installation?.id,
                            repository: payload?.repository?.name,
                            isDataCenterEvent,
                        },
                    });
                })
                .catch((error) => {
                    this.logger.error({
                        message: 'Error enqueuing webhook',
                        context: BitbucketController.name,
                        error,
                        metadata: {
                            event,
                            platformType: PlatformType.BITBUCKET,
                            isDataCenterEvent,
                        },
                    });
                });
        });
    }
}
