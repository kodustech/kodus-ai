import { Inject, Injectable } from '@nestjs/common';

import type { IUser } from '@libs/identity/domain/user/interfaces/user.interface';

import { RUNTIME_RELEASE_GATE, RUNTIME_RELEASE_TRACK, type RuntimeReleaseGate } from '../../domain/ports';

export type RuntimeEntitlement = {
    /** The bound release gate's answer: released AND licensed. Every Runtime screen works only on this. */
    enabled: boolean;
    /** The release check alone. Released and not enabled: the web shows the Runtime locked, with a plan CTA. */
    released: boolean;
};

const NO: RuntimeEntitlement = { enabled: false, released: false };

/**
 * GET /runtime/entitlement: whether the Runtime is open to the caller's organization (`enabled`, the bound release
 * gate's answer, released AND licensed, `libs/ee/runtime/licensed-runtime-release.gate.ts`) and whether it is
 * released to it at all (`released`, the release-track check alone). The web shows the Runtime on `enabled`, shows
 * it locked on `released` without `enabled`, and hides it otherwise, so the screen and the API never disagree.
 * Serves no Runtime data, only the two answers; the release is asked first, and an org it is not released to never
 * reaches the license. No organization, or a check that throws, is a no.
 */
@Injectable()
export class GetRuntimeEntitlementUseCase {
    constructor(
        @Inject(RUNTIME_RELEASE_GATE) private readonly gate: RuntimeReleaseGate,
        @Inject(RUNTIME_RELEASE_TRACK) private readonly release: RuntimeReleaseGate,
    ) {}

    async execute(input: { user: Partial<IUser> }): Promise<RuntimeEntitlement> {
        const organizationId = input.user?.organization?.uuid;
        if (!organizationId) return NO;
        const released = (await this.release.isEnabledFor(organizationId).catch(() => false)) === true;
        if (!released) return NO;
        const enabled = (await this.gate.isEnabledFor(organizationId).catch(() => false)) === true;
        return { enabled, released };
    }
}
