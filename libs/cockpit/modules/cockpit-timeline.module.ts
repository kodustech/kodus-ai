import { forwardRef, Module } from '@nestjs/common';

import { CodeReviewSettingsLogModule } from '@libs/ee/codeReviewSettingsLog/codeReviewSettingsLog.module';
import { ConnectionAccessModule } from '@libs/identity/modules/connection-access.module';

import { GetTimelineMarkersUseCase } from '../application/use-cases/get-timeline-markers.use-case';
import { CockpitModule } from './cockpit.module';

/**
 * The Cockpit timeline reads the settings audit log. Kept out of
 * CockpitModule, which the worker also loads for the report crons: importing
 * the audit-log module there would register its event listener in the worker.
 */
@Module({
    imports: [
        forwardRef(() => CockpitModule),
        forwardRef(() => CodeReviewSettingsLogModule),
        ConnectionAccessModule,
    ],
    providers: [GetTimelineMarkersUseCase],
    exports: [GetTimelineMarkersUseCase],
})
export class CockpitTimelineModule {}
