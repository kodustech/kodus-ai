import { ConflictException } from '@nestjs/common';

import { runtimeEnvironmentNameKey } from '@libs/common/utils/codeManagement/codeCommentMarkers';

import type { ProductEnvironmentStore } from '../domain/ports';

/**
 * Environments that share a primary repository are told apart by name (`@kody proof <name>`, "Kody Proof (<name>)"):
 * two of them may not write the same name, compared the way a comment writes it (case and spaces aside).
 */
export async function ensureEnvironmentNameFree(
    environments: Pick<ProductEnvironmentStore, 'listByRepository'>,
    target: { organizationId: string; repositoryId: string; environmentId?: string },
    name: string,
): Promise<void> {
    if (!environments.listByRepository) return;
    const key = runtimeEnvironmentNameKey(name);
    const siblings = await environments.listByRepository(target.organizationId, target.repositoryId);
    if (siblings.some((e) => e.environmentId !== target.environmentId && runtimeEnvironmentNameKey(e.name ?? '') === key)) {
        throw new ConflictException(`Another environment of this repository is already named "${name}". Environments of one repository need different names, so a comment can name one: \`@kody proof <name>\`.`);
    }
}
