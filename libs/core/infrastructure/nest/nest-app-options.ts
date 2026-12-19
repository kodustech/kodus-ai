import type { NestApplicationOptions } from '@nestjs/common';
import type { NestApplicationContextOptions } from '@nestjs/common/interfaces/nest-application-context-options.interface';

/**
 * Options every Nest entry point boots with: spread them into each
 * `NestFactory.create` / `createApplicationContext` call.
 *
 * Nest 11 identifies dynamic modules by reference: two identical
 * `forRoot()` imports (ScheduleModule in CronModule and NotificationModule)
 * became two instances, and every @Cron and some @OnEvent handlers ran
 * twice per process. 'deep-hash' keeps one instance per identical module.
 *
 * No `snapshot: true`: it needs @nestjs/devtools-integration, which is not
 * installed, and past @nestjs/core 11.1.19 it hangs NestFactory.create()
 * with no error.
 */
export const NEST_APP_OPTIONS = {
    moduleIdGeneratorAlgorithm: 'deep-hash',
} as const satisfies NestApplicationContextOptions;

/**
 * Routing options of the HTTP entry points (api, webhooks): spread them after
 * NEST_APP_OPTIONS into `NestFactory.create`.
 *
 * Express matches routes in registration order, and Nest registers them in
 * declaration order, so a `@Get(':id')` declared above `@Get('count')` would
 * answer `/count` itself. 'specificity' registers literal segments before
 * parameters before wildcards, whatever the declaration order. Every overlap
 * the API has today (e.g. `/issues/count` and `/issues/:id`) already declares
 * the literal route first, so this changes no current route; it keeps the
 * next one from depending on where it is written.
 *
 * Two routes with the same method, path and version fail the boot instead of
 * one of them silently never running.
 */
export const NEST_HTTP_ROUTING_OPTIONS = {
    routeResolutionStrategy: 'specificity',
    routeConflictPolicy: { duplicate: 'error' },
} as const satisfies NestApplicationOptions;
