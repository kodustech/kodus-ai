import { createLogger } from '@libs/core/log/logger';
import { Controller, HttpStatus, Post, Req, Res } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';
import { gitlabDefaultBranchPushOf } from '@libs/platform/infrastructure/webhooks/gitlab/default-branch-push';
import { Request, Response } from 'express';
import pLimit from 'p-limit';

import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { Public } from '@libs/identity/infrastructure/adapters/services/auth/public.decorator';
import { EnqueueWebhookUseCase } from '@libs/platform/application/use-cases/webhook/enqueue-webhook.use-case';
import { readWebhookSignature } from '@libs/common/utils/webhooks/webhookSignature';

@Public()
@Controller('gitlab')
export class GitlabController {
    private readonly logger = createLogger(GitlabController.name);
    constructor(
        private readonly enqueueWebhookUseCase: EnqueueWebhookUseCase,
        @InjectDataSource() private readonly db: Pick<DataSource, 'query'>,
    ) {}

    private readonly knownBranches = new Map<string, number>();
    private readonly limitLookup = pLimit(16);

    private async shouldQueue(
        projectId: string,
        branch: string,
    ): Promise<boolean> {
        // Never retain a miss. A newly selected branch must work immediately.
        const key = projectId + ':' + branch;
        if ((this.knownBranches.get(key) ?? 0) > Date.now()) return true;
        // A burst must neither reject GitLab deliveries nor bypass branch filtering.
        return this.limitLookup(async () => {
            if ((this.knownBranches.get(key) ?? 0) > Date.now()) return true;
            try {
                const rows = await this.db.query(
                    `SELECT 1 FROM runtime_environments
                 WHERE submitted_recipe -> 'gitSource' ->> 'repositoryId' = $1
                   AND submitted_recipe -> 'gitSource' ->> 'branch' = $2
                 LIMIT 1`,
                    [projectId, branch],
                );
                if (!rows.length) return false;
                if (this.knownBranches.size >= 2000) this.knownBranches.clear();
                this.knownBranches.set(key, Date.now() + 15000);
                return true;
            } catch {
                this.logger.warn({
                    message:
                        'GitLab branch lookup unavailable, deferring to the worker',
                    context: GitlabController.name,
                    metadata: { projectId },
                });
                return true;
            }
        });
    }

    @Post('/webhook')
    async handleWebhook(@Req() req: Request, @Res() res: Response) {
        const event = req.headers['x-gitlab-event'] as string;
        const payload = req.body as any;

        // Filter unsupported events before enqueueing
        // Push Hook: a default-branch push sets a Kody Runtime environment up again (the handler drops the rest).
        const supportedEvents = [
            'Merge Request Hook',
            'Note Hook',
            'Push Hook',
        ];
        if (!supportedEvents.includes(event)) {
            return res
                .status(HttpStatus.OK)
                .send('Webhook ignored (event not supported)');
        }

        if (event === 'Push Hook') {
            const id = payload?.project?.id ?? payload?.project_id;
            const default_branch = payload?.project?.default_branch;
            const push = gitlabDefaultBranchPushOf(
                event,
                {
                    ref: payload?.ref,
                    after: payload?.after,
                    project: { default_branch },
                },
                true,
            );
            if (
                !push ||
                !['number', 'string'].includes(typeof id) ||
                !/^[1-9][0-9]{0,19}$/.test(String(id))
            ) {
                return res
                    .status(HttpStatus.OK)
                    .send('Webhook ignored (invalid push)');
            }
            if (push.branch !== default_branch) {
                const allowed = await this.shouldQueue(String(id), push.branch);
                if (!allowed)
                    return res
                        .status(HttpStatus.OK)
                        .send('Webhook ignored (untracked branch)');
            }
        }
        res.status(HttpStatus.OK).send('Webhook received');

        const signature = readWebhookSignature(
            PlatformType.GITLAB,
            req.headers,
            (req as Request & { rawBody?: Buffer }).rawBody,
        );

        setImmediate(() => {
            void this.enqueueWebhookUseCase
                .execute({
                    platformType: PlatformType.GITLAB,
                    event,
                    signature,
                    payload,
                })
                .catch((error) => {
                    this.logger.error({
                        message: 'Error enqueuing webhook',
                        context: GitlabController.name,
                        error,
                        metadata: { event, platformType: PlatformType.GITLAB },
                    });
                });
        });
    }
}
