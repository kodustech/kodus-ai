import { Inject, Injectable, NotFoundException } from '@nestjs/common';

import {
    IOutboxMessageRepository,
    OUTBOX_MESSAGE_REPOSITORY_TOKEN,
} from '@libs/core/workflow/domain/contracts/outbox-message.repository.contract';
import { Action, ResourceType } from '@libs/identity/domain/permissions/enums/permissions.enum';
import type { IUser } from '@libs/identity/domain/user/interfaces/user.interface';
import { AuthorizationService } from '@libs/identity/infrastructure/adapters/services/permissions/authorization.service';
import { RuntimeCommandName, runtimeCommandOutboxMessage } from '@libs/runtime/contracts/runtime-commands';

import { RUNTIME_CLOCK, RUNTIME_PRODUCT_ENVIRONMENT_STORE, type Clock, type ProductEnvironmentStore } from '../../domain/ports';
import type { RuntimeAuthorization } from '../run-access.service';
import { orgOf, validId } from './environment-view';

/**
 * POST /runtime/environments/:id/template/retry — the environment's template stopped rebuilding after repeated failures
 * (`retries_stopped`); this lets the Runtime build it on the next need. The API never writes Runtime state: the decision
 * goes on the outbox and the Runtime releases the template (only of this org's environment).
 */
@Injectable()
export class RetryEnvironmentTemplateUseCase {
    constructor(
        @Inject(RUNTIME_PRODUCT_ENVIRONMENT_STORE)
        private readonly environments: ProductEnvironmentStore,
        @Inject(AuthorizationService)
        private readonly authorization: RuntimeAuthorization,
        @Inject(OUTBOX_MESSAGE_REPOSITORY_TOKEN)
        private readonly outbox: IOutboxMessageRepository,
        @Inject(RUNTIME_CLOCK)
        private readonly now: Clock,
    ) {}

    async execute(input: { user: Partial<IUser>; environmentId: string }) {
        const organizationId = orgOf(input.user);
        const env = validId(input.environmentId) ? await this.environments.get(organizationId, input.environmentId) : null;
        if (!env || env.organizationId !== organizationId) throw new NotFoundException('Environment not found');
        await this.authorization.ensure({ user: input.user, action: Action.Update, resource: ResourceType.CodeReviewSettings });
        const requestedAt = this.now().toISOString();
        await this.outbox.create(
            runtimeCommandOutboxMessage(
                RuntimeCommandName.EnvironmentTemplateRetryRequested,
                {
                    environmentId: env.environmentId,
                    organizationId,
                    requestedBy: { userId: input.user.uuid!, ...(input.user.email ? { email: input.user.email } : {}) },
                    requestedAt,
                },
                `${env.environmentId}:template-retry:${requestedAt}`,
            ),
        );
        return { environmentId: env.environmentId, requestedAt };
    }
}
