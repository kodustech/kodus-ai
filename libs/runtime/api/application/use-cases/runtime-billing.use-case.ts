import { Inject, Injectable, Optional } from '@nestjs/common';

import { LICENSE_SERVICE_TOKEN, type ILicenseService } from '@libs/ee/license/interfaces/license.interface';
import type { IUser } from '@libs/identity/domain/user/interfaces/user.interface';
import { RUNTIME_CLOCK, RUNTIME_USAGE_REPORT_READER, type Clock } from '../../domain/ports';
import { runtimeBillingSummary, type RuntimeBillingUsageReader } from '../../domain/runtime-billing';
import { currentUsageMonth } from '../../domain/usage-report';
import { createLogger } from '@libs/core/log/logger';
import { orgOf } from './environment-view';

@Injectable()
export class GetRuntimeBillingSummaryUseCase {
    private readonly logger = createLogger(GetRuntimeBillingSummaryUseCase.name);

    constructor(
        @Inject(RUNTIME_USAGE_REPORT_READER) private readonly reader: RuntimeBillingUsageReader,
        @Inject(RUNTIME_CLOCK) private readonly clock: Clock,
        @Optional() @Inject(LICENSE_SERVICE_TOKEN) private readonly license?: Pick<ILicenseService, 'validateOrganizationLicense' | 'getCreditBalance'>,
    ) {}

    private unavailable(what: string, organizationId: string, error: unknown): null {
        this.logger.warn({ message: `Runtime billing ${what} unavailable`, context: GetRuntimeBillingSummaryUseCase.name, error: error instanceof Error ? error : undefined, metadata: { organizationId } });
        return null;
    }

    async execute({ user }: { user: Partial<IUser> }) {
        const organizationId = orgOf(user);
        const now = this.clock();
        const month = currentUsageMonth(now);
        const [usage, license, wallet] = await Promise.all([
            this.reader.billingMachineTime(organizationId, month.start, now),
            this.license?.validateOrganizationLicense({ organizationId }).catch((error: unknown) => this.unavailable('license', organizationId, error)),
            this.license?.getCreditBalance({ organizationId }).catch((error: unknown) => this.unavailable('credit balance', organizationId, error)),
        ]);
        return runtimeBillingSummary(month, usage, license ?? null, wallet?.balanceUsd ?? license?.creditBalanceUsd ?? null);
    }
}
