/**
 * Enterprise Code — see `license_ee.md`. The Kody Runtime's release gate: released to the organization AND licensed to it.
 */
import type { RuntimeReleaseGate } from '@libs/runtime/api/domain/ports';

import type { RuntimeEntitlement } from './licensed-runtime-entitlement';

/**
 * Bound to `RUNTIME_RELEASE_GATE`, so every entry point that starts or shows Runtime work (dashboard and CLI routes,
 * MCP tools, the PR trigger, cell enrollment, the scheduled requesters) asks both: the release (the organization's
 * track while the Runtime is in alpha) and the license. The release is asked first: it is a local read, and an org
 * the Runtime is not released to never reaches the license service. At GA the release check drops out of this
 * composition, the license stays. Fails closed: no organization, or a check that throws, is a no.
 */
export class LicensedRuntimeRelease implements RuntimeReleaseGate {
    constructor(
        private readonly release: RuntimeReleaseGate,
        private readonly entitlement: RuntimeEntitlement,
    ) {}

    async isEnabledFor(organizationId: string | undefined): Promise<boolean> {
        if (!organizationId) return false;
        try {
            if (!(await this.release.isEnabledFor(organizationId))) return false;
            return await this.entitlement.isEntitled(organizationId);
        } catch {
            return false;
        }
    }
}
