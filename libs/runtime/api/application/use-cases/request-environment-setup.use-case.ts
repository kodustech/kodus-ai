import { Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';

import { Action, ResourceType } from '@libs/identity/domain/permissions/enums/permissions.enum';
import type { IUser } from '@libs/identity/domain/user/interfaces/user.interface';
import { AuthorizationService } from '@libs/identity/infrastructure/adapters/services/permissions/authorization.service';

import { type Clock, RUNTIME_CLOCK, RUNTIME_PRODUCT_ENVIRONMENT_STORE, type ProductEnvironment, type ProductEnvironmentStore } from '../../domain/ports';
import { isSetupInFlight } from '../../domain/setup-in-flight';
import { environmentRepositoryIds, RuntimeEnvironmentMembers } from '../environment-members.service';
import type { RuntimeAuthorization } from '../run-access.service';
import { RuntimeSetupRequester } from '../runtime-setup-requester.service';
import { EnvironmentViewBuilder, orgOf, validId } from './environment-view';

/** POST /runtime/environments/:id/setup — (re)build the environment from its recipe on the default branch. */
@Injectable()
export class RequestEnvironmentSetupUseCase {
    constructor(
        @Inject(RUNTIME_PRODUCT_ENVIRONMENT_STORE)
        private readonly environments: ProductEnvironmentStore,
        @Inject(AuthorizationService)
        private readonly authorization: RuntimeAuthorization,
        private readonly setups: RuntimeSetupRequester,
        // Required by Nest; made without it (the older tests), only the environment's own repository is checked.
        @Inject(RuntimeEnvironmentMembers)
        private readonly members?: RuntimeEnvironmentMembers,
        // Required by Nest; made without it (the older tests), every request starts a setup.
        @Inject(EnvironmentViewBuilder)
        private readonly views?: Pick<EnvironmentViewBuilder, 'setup'>,
        @Optional() @Inject(RUNTIME_CLOCK)
        private readonly now: Clock = () => new Date(),
    ) {}

    async execute(input: { user: Partial<IUser>; environmentId: string }): Promise<ProductEnvironment> {
        const organizationId = orgOf(input.user);
        const env = validId(input.environmentId) ? await this.environments.get(organizationId, input.environmentId) : null;
        if (!env || env.organizationId !== organizationId) throw new NotFoundException('Environment not found');
        await this.authorization.ensure({
            user: input.user,
            action: Action.Update,
            resource: ResourceType.CodeReviewSettings,
            repoIds: await environmentRepositoryIds(this.members, env),
        });
        return (await this.startFor(env, input.user)).environment;
    }

    /**
     * The setup request itself, for a caller that already checked a stronger permission (the settings route, Manage on the
     * environment): a setup already on its way answers a second request (a double click, a second tab, a size saved while
     * one runs), because another one would start another machine. The answer is the environment as it stands, still setting
     * up, and `inFlight`.
     */
    async startFor(env: ProductEnvironment, user: Partial<IUser>): Promise<{ environment: ProductEnvironment; inFlight: boolean }> {
        if (this.views && isSetupInFlight(env, await this.views.setup(env.organizationId, env.environmentId), this.now())) return { environment: env, inFlight: true };
        return { environment: await this.setups.request(env, user), inFlight: false };
    }

    /** Whether the environment ever asked for a setup (its record, or the product row's request): a first one takes any size anyway. */
    async everSetUp(env: ProductEnvironment): Promise<boolean> {
        if (env.setupRequestedAt) return true;
        return !!(this.views && (await this.views.setup(env.organizationId, env.environmentId)));
    }
}
