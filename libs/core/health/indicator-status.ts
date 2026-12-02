import { HealthIndicatorStatus } from '@nestjs/terminus';

/**
 * A check's status as terminus reports it. Read through this because, with
 * `strictNullChecks` off, terminus 12's result type keeps only its failure
 * arm (`undefined extends object` holds there) and types `status` as
 * `'down' | 'degraded'`, which turns an `'up'` comparison into a type error.
 */
export const statusOf = (check: {
    status: HealthIndicatorStatus;
}): HealthIndicatorStatus => check.status;
