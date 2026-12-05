import { Module } from '@nestjs/common';

import { EmailModule } from '@libs/common/email/email.module';
import { environment } from '@libs/ee/configs/environment';
import { DeleteOwnAccountUseCase } from '@libs/data-deletion/application/use-cases/delete-own-account.use-case';
import { GetOrganizationDeletionPreviewUseCase } from '@libs/data-deletion/application/use-cases/get-organization-deletion-preview.use-case';
import { RequestOrganizationDeletionUseCase } from '@libs/data-deletion/application/use-cases/request-organization-deletion.use-case';
import { BILLING_DELETION_TOKEN } from '@libs/data-deletion/domain/contracts/billing-deletion.contract';
import { FENCE_EFFECTS_TOKEN } from '@libs/data-deletion/domain/contracts/fence-effects.contract';
import {
    HttpBillingDeletion,
    SelfHostedBillingDeletion,
} from '@libs/data-deletion/infrastructure/billing/billing-deletion.client';
import { OrganizationFenceEffects } from '@libs/data-deletion/infrastructure/fence/organization-fence-effects';
import { OrganizationFenceService } from '@libs/data-deletion/infrastructure/fence/organization-fence.service';
import { OrganizationDeletionRepository } from '@libs/data-deletion/infrastructure/repositories/organization-deletion.repository';

import { DataDeletionCoreModule } from './data-deletion-core.module';

/** Billing exists only on the cloud; self-hosted has nothing to freeze. */
export const billingDeletionProvider = {
    provide: BILLING_DELETION_TOKEN,
    useFactory: () =>
        environment.API_CLOUD_MODE === true
            ? new HttpBillingDeletion()
            : new SelfHostedBillingDeletion(),
};

/**
 * Account and organization deletion: the API's endpoints, and the fence the
 * deletion runner reuses to roll a `requested` deletion forward.
 */
@Module({
    imports: [DataDeletionCoreModule, EmailModule],
    providers: [
        DeleteOwnAccountUseCase,
        GetOrganizationDeletionPreviewUseCase,
        RequestOrganizationDeletionUseCase,
        OrganizationDeletionRepository,
        OrganizationFenceService,
        billingDeletionProvider,
        { provide: FENCE_EFFECTS_TOKEN, useClass: OrganizationFenceEffects },
    ],
    exports: [
        DeleteOwnAccountUseCase,
        GetOrganizationDeletionPreviewUseCase,
        RequestOrganizationDeletionUseCase,
        OrganizationDeletionRepository,
        OrganizationFenceService,
        billingDeletionProvider,
        DataDeletionCoreModule,
    ],
})
export class DataDeletionModule {}
