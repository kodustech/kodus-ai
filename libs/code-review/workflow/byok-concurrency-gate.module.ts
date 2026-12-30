import { Module, forwardRef } from '@nestjs/common';

import { WorkflowCoreModule } from '@libs/core/workflow/modules/workflow-core.module';
import { OrganizationParametersModule } from '@libs/organization/modules/organizationParameters.module';
import { ParametersModule } from '@libs/organization/modules/parameters.module';

import { ByokConcurrencyGateService } from './byok-concurrency-gate.service';

/**
 * The BYOK concurrency gate (#2234) as its own module, in the shape
 * TraceContextModule was split out of CliReviewModule: a leaf every
 * BYOK-origination job processor admits through — code review, CLI review,
 * security scan, implementation verification — without each of those module
 * graphs owning the gate or importing the review pipeline.
 *
 * WorkflowCoreModule (@Global) carries the distributed lock and the
 * job/outbox repositories; the organization modules carry the BYOK config
 * and the code review config the gate reads. The message broker token comes
 * from the @Global rabbitmq module, as it does for the pipeline today.
 */
@Module({
    imports: [
        WorkflowCoreModule,
        // forwardRef for both org modules: this gate sits inside the cycle
        // org-parameters → platform → security-scan/pipeline → gate, so a
        // bare binding would be read while parameters.module is still
        // evaluating (TDZ ReferenceError at bundle boot). forwardRef defers
        // the access until the DI container resolves it, post-boot.
        forwardRef(() => OrganizationParametersModule),
        forwardRef(() => ParametersModule),
    ],
    providers: [ByokConcurrencyGateService],
    exports: [ByokConcurrencyGateService],
})
export class ByokConcurrencyGateModule {}
