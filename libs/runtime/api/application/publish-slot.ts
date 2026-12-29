import { sha256Hex } from '@libs/runtime/contracts/derive-id';
import type { PublishEnvironmentRef } from '@libs/runtime-publish/domain/run-target';

import { ownsPublishSlot } from '../domain/environment-scope';
import type { ProductEnvironment, ProductEnvironmentStore } from '../domain/ports';

/**
 * The comment and check slot a Run (or a suite run) of this environment publishes under when the environment shares
 * its primary repository with others (environment-scope.ts ownsPublishSlot); undefined: the slot it always had. A PR
 * of a member repository already gets its own slot from the workspace (publish-environment.ts).
 */
export async function publishSlotOf(
    environments: Pick<ProductEnvironmentStore, 'listByRepository'> | undefined,
    env: Pick<ProductEnvironment, 'environmentId' | 'organizationId' | 'repositoryId' | 'repositoryName' | 'name' | 'scope'>,
    prRepositoryId: string,
): Promise<PublishEnvironmentRef | undefined> {
    if (!environments?.listByRepository || env.repositoryId !== prRepositoryId) return undefined;
    const siblings = await environments.listByRepository(env.organizationId, env.repositoryId);
    if (!ownsPublishSlot(env, siblings)) return undefined;
    return { key: sha256Hex(`environment:${env.environmentId}`, 16), name: env.name?.trim() || env.repositoryName.split('/').pop() || env.repositoryName };
}
