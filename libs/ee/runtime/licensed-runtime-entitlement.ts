/**
 * Enterprise Code — see `license_ee.md`. Whether an organization's license grants the Kody Runtime, asked of the license service.
 */
import { createLogger } from '@libs/core/log/logger';
import type { ILicenseService, OrganizationLicenseValidationResult } from '@libs/ee/license/interfaces/license.interface';

import { isKodyRuntimeEntitled } from './runtime-entitlement-policy';

/** What the Runtime's release gate asks of the license. */
export interface RuntimeEntitlement {
    /** False on any doubt: no organization, no license, a license that does not grant it, a read that never happened. */
    isEntitled(organizationId: string | undefined): Promise<boolean>;
}

type Clock = { now(): number };
type Known = { entitled: boolean; at: number };
type DenyReason = 'not_entitled' | 'license_unavailable';

const LOGGED_LIMIT = 1000;
const KNOWN_LIMIT = 10_000;

/**
 * Reads the organization's license (self-hosted: its key; Cloud: billing, org-wide) and applies the Runtime policy.
 * Each entry point that starts or shows Runtime work asks it per request, so answers are kept per organization for
 * `FRESH_MS`: a grant or a revocation reaches every replica within that time. When the license service cannot answer
 * (Cloud billing down), the last definite answer stands for up to `STALE_MS` so an outage does not close the Runtime
 * to paying orgs; with nothing known, or past that, it denies. A denial only refuses new work: Runs already accepted
 * never ask again, so they finish.
 */
export class LicensedRuntimeEntitlement implements RuntimeEntitlement {
    static readonly FRESH_MS = 5 * 60_000;
    static readonly STALE_MS = 6 * 60 * 60_000;

    private readonly logger = createLogger(LicensedRuntimeEntitlement.name);
    private readonly known = new Map<string, Known>();
    private readonly inFlight = new Map<string, Promise<boolean>>();
    private readonly logged = new Set<string>();

    constructor(
        private readonly license: Pick<ILicenseService, 'validateOrganizationLicense'>,
        private readonly clock: Clock = Date,
    ) {}

    async isEntitled(organizationId: string | undefined): Promise<boolean> {
        if (!organizationId) return false;
        const last = this.known.get(organizationId);
        if (last && this.clock.now() - last.at < LicensedRuntimeEntitlement.FRESH_MS) return last.entitled;
        // A burst of requests for one organization shares one license read.
        let pending = this.inFlight.get(organizationId);
        if (!pending) {
            pending = this.read(organizationId).finally(() => this.inFlight.delete(organizationId));
            this.inFlight.set(organizationId, pending);
        }
        return pending;
    }

    private async read(organizationId: string): Promise<boolean> {
        let answer: OrganizationLicenseValidationResult | undefined;
        try {
            answer = await this.license.validateOrganizationLicense({ organizationId });
        } catch {
            answer = undefined;
        }
        const now = this.clock.now();

        if (!answer || answer.unavailable) {
            const last = this.known.get(organizationId);
            if (last && now - last.at < LicensedRuntimeEntitlement.STALE_MS) return last.entitled;
            this.denied(organizationId, 'license_unavailable');
            return false;
        }

        const entitled = isKodyRuntimeEntitled(answer);
        this.remember(organizationId, { entitled, at: now });
        if (!entitled) this.denied(organizationId, 'not_entitled');
        return entitled;
    }

    private remember(organizationId: string, known: Known): void {
        if (!this.known.has(organizationId) && this.known.size >= KNOWN_LIMIT) this.known.clear();
        this.known.set(organizationId, known);
    }

    private denied(organizationId: string, reason: DenyReason): void {
        const key = `${organizationId}:${reason}`;
        if (this.logged.has(key)) return;
        if (this.logged.size >= LOGGED_LIMIT) this.logged.clear();
        this.logged.add(key);
        this.logger.warn({
            message: `Kody Runtime is not licensed to this organization (${reason})`,
            context: LicensedRuntimeEntitlement.name,
            metadata: { organizationId, reason },
        });
    }
}
