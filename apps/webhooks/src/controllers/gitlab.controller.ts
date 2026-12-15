import { createLogger } from '@libs/core/log/logger';
import { Controller, HttpStatus, Post, Req, Res } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';
import { gitlabDefaultBranchPushOf } from '@libs/platform/infrastructure/webhooks/gitlab/default-branch-push';
import { Request, Response } from 'express';

import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { Public } from '@libs/identity/infrastructure/adapters/services/auth/public.decorator';
import { EnqueueWebhookUseCase } from '@libs/platform/application/use-cases/webhook/enqueue-webhook.use-case';

@Public()
@Controller('gitlab')
export class GitlabController {
    private readonly logger = createLogger(GitlabController.name);
    constructor(
        private readonly enqueueWebhookUseCase: EnqueueWebhookUseCase,
        @InjectDataSource() private readonly db: Pick<DataSource, 'query'>,
    ) {}

    private readonly branches = new Map<
        string,
        { until: number; names: Set<string> }
    >();

    private async shouldQueue(event: string, payload: any): Promise<boolean> {
        if (event !== 'Push Hook') return true;
        const push = gitlabDefaultBranchPushOf(event, payload, true);
        if (!push) return false;
        if (push.branch === payload.project.default_branch) return true;
        const id = String(payload.project.id ?? payload.project_id ?? '');
        if (!id) return false;
        // Only a queue filter. The worker still resolves host, connection and membership.
        const cached = this.branches.get(id);
        if (cached && cached.until > Date.now())
            return cached.names.has(push.branch);
        const rows: { branch: string }[] = await this.db.query(
            `SELECT DISTINCT submitted_recipe -> 'gitSource' ->> 'branch' AS branch
               FROM runtime_environments
              WHERE submitted_recipe -> 'gitSource' ->> 'repositoryId' = $1
                AND submitted_recipe -> 'gitSource' ->> 'branch' IS NOT NULL`,
            [id],
        );
        const names = new Set(rows.map((row) => row.branch));
        if (this.branches.size >= 2000) this.branches.clear();
        this.branches.set(id, { names, until: Date.now() + 15000 });
        return names.has(push.branch);
    }

    @Post('/webhook')
    handleWebhook(@Req() req: Request, @Res() res: Response) {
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

        res.status(HttpStatus.OK).send('Webhook received');

        setImmediate(() => {
            void this.shouldQueue(event, payload)
                .then(async (allowed) => {
                    if (!allowed) return;
                    await this.enqueueWebhookUseCase.execute({
                        platformType: PlatformType.GITLAB,
                        event,
                        payload,
                    });
                    this.logger.log({
                        message: `Webhook enqueued, ${event}`,
                        context: GitlabController.name,
                        metadata: {
                            event,
                            installationId: payload?.installation?.id,
                            repository: payload?.repository?.name,
                        },
                    });
                })
                .catch((error) => {
                    this.logger.error({
                        message: 'Error enqueuing webhook',
                        context: GitlabController.name,
                        error,
                        metadata: {
                            event,
                            platformType: PlatformType.GITLAB,
                        },
                    });
                });
        });
    }
}
