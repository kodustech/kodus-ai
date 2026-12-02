import { Injectable } from '@nestjs/common';
import {
    HealthIndicatorStatus,
    TypeOrmHealthIndicator,
    MongooseHealthIndicator,
} from '@nestjs/terminus';

/**
 * Terminus 12 resolves a failed check as `down` (with a `message`) instead of
 * throwing a HealthCheckError, and may also answer `degraded`. Only `up`
 * counts as healthy here: none of these checks opts into `degraded`.
 */
const isUp = (entry: { status: string }): boolean => entry.status === 'up';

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
                .withTimeout(timeoutMs);
            return {
                status: isUp(postgres.postgres) ? 'up' : 'down',
                postgres: postgres.postgres,
            };
        } catch (error) {
            return {
                status: 'down' as const,
                postgres: {
                    status: 'down',
                    message: error instanceof Error ? error.message : 'unknown',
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
                .withTimeout(DATABASE_CHECK_TIMEOUT_MS),
            this.mongooseHealthIndicator
                .pingCheck('mongodb')
                .withTimeout(DATABASE_CHECK_TIMEOUT_MS),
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
