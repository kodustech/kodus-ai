import { Injectable } from '@nestjs/common';
import {
    TypeOrmHealthIndicator,
    MongooseHealthIndicator,
} from '@nestjs/terminus';

import { createLogger } from '@libs/core/log/logger';

import { isUp } from './indicator-status';

const logger = createLogger('DatabaseHealthIndicator');

/**
 * What a failed ping shows. The health routes are public (`GET /health*` in
 * session-exempt-routes.ts) and terminus 12 puts the driver error in the body: host,
 * IP, port and database user (`connect ECONNREFUSED 10.0.3.15:5432`,
 * `password authentication failed for user "..."`). The body says only which
 * database is down, or the timeout; the driver error goes to the log.
 */
const failureWithoutDetails = (database: string) => (failure: unknown) => {
    const error =
        failure instanceof Error ? failure : new Error(String(failure));
    const message = error.message;
    if (/^timeout of \d+ms exceeded$/.test(message)) {
        return { message, code: undefined };
    }
    logger.warn({
        message: `${database} health check failed`,
        context: 'DatabaseHealthIndicator',
        error,
    });
    return { message: `${database} is not available`, code: undefined };
};

/** Time the full health check gives each database ping. */
const DATABASE_CHECK_TIMEOUT_MS = 5000;

@Injectable()
export class DatabaseHealthIndicator {
    constructor(
        private readonly typeOrmHealthIndicator: TypeOrmHealthIndicator,
        private readonly mongooseHealthIndicator: MongooseHealthIndicator,
    ) {}

    /**
     * Postgres-only probe, bounded by a short timeout.
     *
     * Exists for load-balancer probes that must notice a starved connection
     * pool. A pool with every slot pinned (e.g. by long-held advisory locks)
     * still passes a process-liveness check — the event loop is fine, it is
     * the pool that is unusable — so the process keeps serving requests that
     * all stall for `connectionTimeoutMillis`. Acquiring a real connection is
     * the only probe that observes that state.
     *
     * Deliberately does NOT check Mongo: this probe can gate traffic, and a
     * Mongo blip must not take the API out of rotation.
     */
    async isPostgresHealthy(timeoutMs = 3000) {
        try {
            const postgres = await this.typeOrmHealthIndicator
                .pingCheck('postgres')
                .withTimeout(timeoutMs)
                .withFailureData(failureWithoutDetails('postgres'));
            return {
                status: isUp(postgres.postgres) ? 'up' : 'down',
                postgres: postgres.postgres,
            };
        } catch (error) {
            return {
                status: 'down' as const,
                postgres: {
                    status: 'down',
                    message: failureWithoutDetails('postgres')(error).message,
                },
            };
        }
    }

    /**
     * Both databases, pinged at the same time: one slow database answers
     * within one timeout instead of the sum of both.
     */
    async isDatabaseHealthy() {
        const [postgres, mongo] = await Promise.all([
            this.typeOrmHealthIndicator
                .pingCheck('postgres')
                .withTimeout(DATABASE_CHECK_TIMEOUT_MS)
                .withFailureData(failureWithoutDetails('postgres')),
            this.mongooseHealthIndicator
                .pingCheck('mongodb')
                .withTimeout(DATABASE_CHECK_TIMEOUT_MS)
                .withFailureData(failureWithoutDetails('mongodb')),
        ]);

        return {
            database: {
                status:
                    isUp(postgres.postgres) && isUp(mongo.mongodb)
                        ? 'up'
                        : 'down',
                postgres: postgres.postgres,
                mongodb: mongo.mongodb,
            },
        };
    }
}
