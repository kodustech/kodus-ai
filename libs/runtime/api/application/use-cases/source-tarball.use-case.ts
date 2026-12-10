import { pipeline, Readable, Transform } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';

import {
    BadGatewayException,
    BadRequestException,
    ForbiddenException,
    GoneException,
    Inject,
    Injectable,
    NotFoundException,
    ServiceUnavailableException,
    UnauthorizedException,
} from '@nestjs/common';
import { z } from 'zod';

import { createLogger } from '@libs/core/log/logger';
import { sealingKeyFrom } from '@libs/runtime/run/sealed-secret';
import { openSourceTicket, SOURCE_TARBALL_MAX_BYTES, SourceTicketError, type SourceTicketFields } from '@libs/runtime/run/source-ticket';

import {
    RUNTIME_API_CONFIG,
    RUNTIME_CLOCK,
    RUNTIME_SOURCE_TARBALL_PORT,
    type Clock,
    type RuntimeApiConfig,
    type RuntimeSourceTarballPort,
} from '../../domain/ports';

export const SourceTarballBodySchema = z
    .object({
        ticket: z.string().min(1).max(8192),
        sha: z.string().regex(/^[0-9a-f]{40}$/),
    })
    .strict();

/** Redemptions one API process serves at once; the next answers 503 with Retry-After. */
export const SOURCE_REDEEM_MAX_IN_FLIGHT = 8;

/** Seconds the worker waits before it asks again when the product is busy. */
export const SOURCE_REDEEM_RETRY_AFTER_SECONDS = 5;

/** 503: this process already serves SOURCE_REDEEM_MAX_IN_FLIGHT tarballs; the controller sets Retry-After. */
export class SourceTarballBusyException extends ServiceUnavailableException {
    readonly retryAfterSeconds = SOURCE_REDEEM_RETRY_AFTER_SECONDS;

    constructor() {
        super('The product is serving too many source tarballs; retry later');
    }
}

/** Errors the stream once more than `max` bytes went through: the response is cut, never a truncated archive served whole. */
export function cappedStream(max: number): Transform {
    let seen = 0;
    return new Transform({
        transform(chunk: Buffer, _encoding, done) {
            seen += chunk.length;
            if (seen > max) {
                done(new Error(`the source tarball is larger than ${max} bytes`));
                return;
            }
            done(null, chunk);
        },
    });
}

/**
 * POST /internal/runtime/source-tarball — the Runtime worker redeems a source
 * ticket (`run/source-ticket.ts`) for the tarball of one commit, so a PAT
 * never leaves the product. The ticket is the credential: only the product's
 * seal key mints one. The answer is GitHub's archive as is, capped at
 * SOURCE_TARBALL_MAX_BYTES. Answers: 400 bad body, 401 forged, 410 expired,
 * 403 repository no longer connected, 404 no such commit, 502 other GitHub
 * failure, 503 (SourceTarballBusyException) past SOURCE_REDEEM_MAX_IN_FLIGHT
 * redemptions in flight in this process. The ticket, the PAT and GitHub's
 * answer text are never logged or echoed.
 */
@Injectable()
export class RuntimeSourceTarballUseCase {
    private readonly logger = createLogger(RuntimeSourceTarballUseCase.name);
    /** Redemptions from the ticket check until their stream closes (one provider per process). */
    private inFlight = 0;

    constructor(
        @Inject(RUNTIME_API_CONFIG) private readonly config: Pick<RuntimeApiConfig, 'secretSealKey'>,
        @Inject(RUNTIME_SOURCE_TARBALL_PORT) private readonly source: RuntimeSourceTarballPort,
        @Inject(RUNTIME_CLOCK) private readonly clock: Clock,
    ) {}

    async execute(input: { body: unknown; signal?: AbortSignal }): Promise<{ stream: Readable; contentLength?: number }> {
        const body = SourceTarballBodySchema.safeParse(input.body);
        if (!body.success) throw new BadRequestException('The body is { ticket, sha } with a full commit SHA');
        if (!this.config.secretSealKey) throw new ServiceUnavailableException('Runtime source tarball unavailable');

        const fields = this.ticketFields(body.data.ticket);
        if (this.inFlight >= SOURCE_REDEEM_MAX_IN_FLIGHT) throw new SourceTarballBusyException();
        this.inFlight++;
        let released = false;
        const release = () => {
            if (released) return;
            released = true;
            this.inFlight--;
        };
        try {
            const out = await this.serve(fields, body.data.sha, input.signal);
            out.stream.once('close', release);
            return out;
        } catch (error) {
            release();
            throw error;
        }
    }

    private async serve(fields: SourceTicketFields, sha: string, signal?: AbortSignal): Promise<{ stream: Readable; contentLength?: number }> {
        const meta = { organizationId: fields.organizationId, repositoryId: fields.repositoryId };
        const answer = await this.source.open({
            organizationId: fields.organizationId,
            teamId: fields.teamId,
            repositoryId: fields.repositoryId,
            repositoryName: fields.repositoryName,
            sha,
            signal,
        });
        if (answer.kind !== 'ok') {
            this.logger.warn({ message: 'Runtime source tarball not served', context: RuntimeSourceTarballUseCase.name, metadata: { ...meta, outcome: answer.kind } });
            if (answer.kind === 'not_found') throw new NotFoundException('GitHub has no such commit for this repository');
            if (answer.kind === 'refused') throw new ForbiddenException('The Git connection of this repository no longer serves it');
            throw new BadGatewayException('GitHub did not serve the source tarball');
        }
        if (answer.contentLength !== undefined && answer.contentLength > SOURCE_TARBALL_MAX_BYTES) {
            await answer.body.cancel().catch((error: Error) =>
                this.logger.warn({ message: 'Runtime source tarball cancel failed', context: RuntimeSourceTarballUseCase.name, metadata: { ...meta, error: error.name } }),
            );
            throw new BadGatewayException(`The source tarball is larger than ${SOURCE_TARBALL_MAX_BYTES} bytes`);
        }
        this.logger.log({ message: 'Runtime source tarball served', context: RuntimeSourceTarballUseCase.name, metadata: meta });
        // pipeline, not pipe: a GitHub stream that breaks mid-way ends the response with an error instead of hanging it.
        const stream = cappedStream(SOURCE_TARBALL_MAX_BYTES);
        pipeline(Readable.fromWeb(answer.body as unknown as WebReadableStream<Uint8Array>), stream, (error) => {
            if (error) this.logger.warn({ message: 'Runtime source tarball cut', context: RuntimeSourceTarballUseCase.name, metadata: { ...meta, error: error.name } });
        });
        return { stream, contentLength: answer.contentLength };
    }

    private ticketFields(ticket: string): SourceTicketFields {
        try {
            return openSourceTicket(ticket, sealingKeyFrom(this.config.secretSealKey), this.clock());
        } catch (error) {
            if (error instanceof SourceTicketError) {
                if (error.reason === 'expired') throw new GoneException('The source ticket expired');
                throw new UnauthorizedException('Not a source ticket of this product');
            }
            throw error;
        }
    }
}
