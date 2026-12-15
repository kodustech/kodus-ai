import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import { EmailModule } from '@libs/common/email/email.module';
import { EraseUserUseCase } from '@libs/data-deletion/application/use-cases/erase-user.use-case';
import { EXTERNAL_ERASERS_TOKEN } from '@libs/data-deletion/domain/contracts/external-eraser.contract';
import { USER_DATA_SCRUBBER_TOKEN } from '@libs/data-deletion/domain/contracts/user-data-scrubber.contract';
import { LangfuseTracesEraser } from '@libs/data-deletion/infrastructure/external/langfuse-traces.eraser';
import { PostHogPersonsEraser } from '@libs/data-deletion/infrastructure/external/posthog-persons.eraser';
import { ResendContactsEraser } from '@libs/data-deletion/infrastructure/external/resend-contacts.eraser';
import { CompositeUserScrubber } from '@libs/data-deletion/infrastructure/user-erasure/composite-user-scrubber';
import { MongoUserScrubber } from '@libs/data-deletion/infrastructure/user-erasure/mongo-user-scrubber';

/**
 * Erasing a user, and the external processors both erasures reach. Reaches
 * Postgres through the root DataSource and Mongo through the default
 * connection, so it imports no domain module and any module can import it
 * without a cycle.
 */
@Module({
    imports: [ConfigModule, EmailModule],
    providers: [
        EraseUserUseCase,
        MongoUserScrubber,
        PostHogPersonsEraser,
        ResendContactsEraser,
        LangfuseTracesEraser,
        {
            provide: EXTERNAL_ERASERS_TOKEN,
            inject: [
                PostHogPersonsEraser,
                ResendContactsEraser,
                LangfuseTracesEraser,
            ],
            useFactory: (
                posthog: PostHogPersonsEraser,
                resend: ResendContactsEraser,
                langfuse: LangfuseTracesEraser,
            ) => [posthog, resend, langfuse],
        },
        { provide: USER_DATA_SCRUBBER_TOKEN, useClass: CompositeUserScrubber },
    ],
    exports: [EraseUserUseCase, EXTERNAL_ERASERS_TOKEN],
})
export class DataDeletionCoreModule {}
