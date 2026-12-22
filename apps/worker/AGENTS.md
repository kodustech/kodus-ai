# Worker - RabbitMQ Job Processor

NestJS application context (no HTTP server) that consumes async jobs from RabbitMQ.

## What Agents Get Wrong

- This is NOT a Bull/BullMQ worker. It uses **`@golevelup/nestjs-rabbitmq`** with `@RabbitSubscribe()` decorators
- RabbitMQ needs no plugin: retries with backoff wait in TTL quorum queues (`libs/core/infrastructure/queue/config/rabbitmq-retry-topology.ts`)
- All queues are **quorum queues** (durable, HA) — not classic queues
- Idempotency uses **inbox pattern** (`inboxRepository.claim()`) — always check before processing
- Error handling: handlers ACK immediately, errors trigger retry via the retry wait queues. Jobs must be marked FAILED in DB on error (prevents stuck PENDING)
- Outbox relay runs as a continuous polling loop (not cron), started on `onApplicationBootstrap()`
- Scheduled tasks use `@nestjs/schedule` with `@Cron()` decorators
- Graceful shutdown via `WorkerDrainService` — waits for active jobs before closing (25s timeout)
- Memory: runs with `--max-old-space-size=2048` for code review analysis
