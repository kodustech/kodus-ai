import { Global, Module } from '@nestjs/common';

import { OrganizationDeletionGuard } from './organization-deletion.guard';

/**
 * Makes the deletion guard available to every consumer, cron and listener
 * of the app that imports it. Callers inject it as optional, so a process
 * without this module behaves as before.
 */
@Global()
@Module({
    providers: [OrganizationDeletionGuard],
    exports: [OrganizationDeletionGuard],
})
export class OrganizationDeletionGuardModule {}
