import { Inject, Injectable } from '@nestjs/common';

import type { IUser } from '@libs/identity/domain/user/interfaces/user.interface';

import { RUNTIME_RELEASE_GATE, type RuntimeReleaseGate } from '../../domain/ports';

/**
 * GET /runtime/entitlement: whether the Runtime is open to the caller's organization, the bound release gate's
 * answer (released AND licensed, `libs/ee/runtime/licensed-runtime-release.gate.ts`). The web shows or hides every
 * Runtime screen on it, so the screen and the API never disagree. Serves no Runtime data, only the yes or no;
 * the gate keeps its answer per organization, so the call is cheap. No organization, or a gate that throws, is a no.
 */
@Injectable()
export class GetRuntimeEntitlementUseCase {
    constructor(@Inject(RUNTIME_RELEASE_GATE) private readonly release: RuntimeReleaseGate) {}

    async execute(input: { user: Partial<IUser> }): Promise<{ enabled: boolean }> {
        const organizationId = input.user?.organization?.uuid;
        if (!organizationId) return { enabled: false };
        const enabled = await this.release.isEnabledFor(organizationId).catch(() => false);
        return { enabled: enabled === true };
    }
}
