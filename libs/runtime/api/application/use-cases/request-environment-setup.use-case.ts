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
        // A setup already on its way answers a second request (a double click, a second tab): another one would start
        // another machine for the same code. The answer is the environment as it stands, still setting up.
        if (this.views && isSetupInFlight(env, await this.views.setup(env.organizationId, env.environmentId), this.now())) return env;
        return this.setups.request(env, input.user);
    }
}
