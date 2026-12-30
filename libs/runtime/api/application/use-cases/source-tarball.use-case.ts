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
import {
    openSourceTicket,
    SOURCE_TARBALL_MAX_BYTES,
    sourceIdentityMismatch,
    sourceScope,
    SourceTicketError,
    type SourceTicketFields,
} from '@libs/runtime/run/source-ticket';

import {
    RUNTIME_API_CONFIG,
    RUNTIME_CLOCK,
    RUNTIME_SOURCE_TARBALL_PORT,
    type Clock,
    type RuntimeApiConfig,
    type RuntimeSourceTarballPort,
    type SourceConnection,
} from '../../domain/ports';
import { CommitShaSchema } from '@libs/runtime/contracts/commit-sha';

/**
 * The body of the redeem and of the authorize: the ticket, the commit, and the
 * identity the worker expects the ticket to carry (the org, and the repository
 * by id, name or both).
 */
export const SourceTarballBodySchema = z
    .object({
        ticket: z.string().min(1).max(8192),
        sha: CommitShaSchema,
        organizationId: z.string().min(1).max(256),
        repositoryId: z.string().min(1).max(256).optional(),
        repositoryName: z.string().min(1).max(512).optional(),
    })
    .strict()
    .refine((body) => body.repositoryId !== undefined || body.repositoryName !== undefined, {
        message: 'repositoryId or repositoryName is required',
    });

type SourceTarballBody = z.infer<typeof SourceTarballBodySchema>;

const BAD_BODY = 'The body is { ticket, sha, organizationId, repositoryId?, repositoryName? } with a full commit SHA and the repository id or name';

/** 403 `source_mismatch`: the ticket names another org or repository than the worker expects. */
export class SourceMismatchException extends ForbiddenException {
    constructor() {
        super({ statusCode: 403, error: 'source_mismatch', message: 'The source ticket is not for this organization and repository' });
    }
}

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
 * seal key mints one. The answer is the Git platform's archive as is (tar.gz, or zip from Azure Repos), capped at
 * SOURCE_TARBALL_MAX_BYTES, with the source scope (`sourceScope`) of the
 * connection it came from. POST .../authorize runs the same checks without
 * calling the Git platform and answers that scope. Answers: 400 bad body, 401 forged,
 * 410 expired, 403 `source_mismatch` (the ticket names another org or
 * repository than the body), 403 repository no longer connected, 404 no such
 * commit, 502 other Git platform failure, 503 (SourceTarballBusyException) past
 * SOURCE_REDEEM_MAX_IN_FLIGHT requests in flight in this process (redeems and
 * authorizes together). The ticket, the PAT and the platform's answer text are never
 * logged or echoed.
 */
@Injectable()
export class RuntimeSourceTarballUseCase {
    private readonly logger = createLogger(RuntimeSourceTarballUseCase.name);
    /** Redeems from the ticket check until their stream closes, and authorizes until they answer (one provider per process). */
    private inFlight = 0;

    constructor(
        @Inject(RUNTIME_API_CONFIG) private readonly config: Pick<RuntimeApiConfig, 'secretSealKey'>,
        @Inject(RUNTIME_SOURCE_TARBALL_PORT) private readonly source: RuntimeSourceTarballPort,
        @Inject(RUNTIME_CLOCK) private readonly clock: Clock,
    ) {}

    async execute(input: { body: unknown; signal?: AbortSignal }): Promise<{ stream: Readable; contentLength?: number; format: 'tar.gz' | 'zip'; scope: string }> {
        const { body, fields } = this.checked(input.body);
        const release = this.claimSlot();
        try {
            const out = await this.serve(fields, body.sha, input.signal);
            out.stream.once('close', release);
            return out;
        } catch (error) {
            release();
            throw error;
        }
    }

    /** POST .../authorize: the scope the redeem of this ticket would carry, from the product's records only (the Git platform is not called). */
    async authorize(input: { body: unknown }): Promise<{ scope: string }> {
        const { fields } = this.checked(input.body);
        const release = this.claimSlot();
        try {
            const answer = await this.source.authorize({
                organizationId: fields.organizationId,
                teamId: fields.teamId,
                repositoryId: fields.repositoryId,
                repositoryName: fields.repositoryName,
            });
            if (answer.kind !== 'ok') {
                this.logger.warn({ message: 'Runtime source not authorized', context: RuntimeSourceTarballUseCase.name, metadata: { ...this.idsOf(fields), outcome: answer.kind } });
                if (answer.kind === 'refused') throw new ForbiddenException('The Git connection of this repository no longer serves it');
                throw new BadGatewayException('Could not check the Git connection of this repository');
            }
            return { scope: this.scopeOf(fields, answer.connection) };
        } finally {
            release();
        }
    }

    /**
     * POST .../link: the same checks as the redeem (body, ticket, expected identity, the repository still connected
     * for this org and team), then the forge's own short-lived signed archive URL instead of the bytes, so the cell
     * downloads from the forge and nothing crosses the hub. `{ url: null, reason }` when the connection has none
     * (any platform but GitHub on github.com with a PAT, or a redirect that is not allowed): the worker then stages
     * the archive as before. The URL is returned to the worker only, never logged.
     */
    async link(input: { body: unknown; signal?: AbortSignal }): Promise<{ url: string } | { url: null; reason: string }> {
        const { body, fields } = this.checked(input.body);
        const release = this.claimSlot();
        try {
            const answer = await this.source.link({
                organizationId: fields.organizationId,
                teamId: fields.teamId,
                repositoryId: fields.repositoryId,
                repositoryName: fields.repositoryName,
                sha: body.sha,
                signal: input.signal,
            });
            if (answer.kind === 'link') {
                this.logger.log({ message: 'Runtime source link resolved', context: RuntimeSourceTarballUseCase.name, metadata: this.idsOf(fields) });
                return { url: answer.url };
            }
            if (answer.kind === 'none') {
                this.logger.log({ message: 'Runtime source has no forge link; the hub serves it', context: RuntimeSourceTarballUseCase.name, metadata: { ...this.idsOf(fields), reason: answer.reason } });
                return { url: null, reason: answer.reason };
            }
            this.logger.warn({ message: 'Runtime source link not served', context: RuntimeSourceTarballUseCase.name, metadata: { ...this.idsOf(fields), outcome: answer.kind } });
            if (answer.kind === 'refused') throw new ForbiddenException('The Git connection of this repository no longer serves it');
            throw new BadGatewayException('Could not check the Git connection of this repository');
        } finally {
            release();
        }
    }

    /** Body (400), seal key (503), ticket (401/410), expected identity (403 source_mismatch), in this order; nothing reaches the port before. */
    private checked(raw: unknown): { body: SourceTarballBody; fields: SourceTicketFields } {
        const body = SourceTarballBodySchema.safeParse(raw);
        if (!body.success) throw new BadRequestException(BAD_BODY);
        if (!this.config.secretSealKey) throw new ServiceUnavailableException('Runtime source tarball unavailable');
        const fields = this.ticketFields(body.data.ticket);
        const mismatch = sourceIdentityMismatch(fields, body.data);
        if (mismatch) {
            // Ids only: the ticket org and repository, what was expected, and which part differs.
            this.logger.warn({
                message: 'Runtime source ticket does not match the expected identity',
                context: RuntimeSourceTarballUseCase.name,
                metadata: {
                    ...this.idsOf(fields),
                    expectedOrganizationId: body.data.organizationId,
                    expectedRepositoryId: body.data.repositoryId,
                    mismatch,
                },
            });
            throw new SourceMismatchException();
        }
        return { body: body.data, fields };
    }

    /** One slot of SOURCE_REDEEM_MAX_IN_FLIGHT, or 503; the release is idempotent. */
    private claimSlot(): () => void {
        if (this.inFlight >= SOURCE_REDEEM_MAX_IN_FLIGHT) throw new SourceTarballBusyException();
        this.inFlight++;
        let released = false;
        return () => {
            if (released) return;
            released = true;
            this.inFlight--;
        };
    }

    private idsOf(fields: SourceTicketFields) {
        return { organizationId: fields.organizationId, teamId: fields.teamId, repositoryId: fields.repositoryId };
    }

    private scopeOf(fields: SourceTicketFields, connection: SourceConnection): string {
        return sourceScope(sealingKeyFrom(this.config.secretSealKey), {
            organizationId: fields.organizationId,
            teamId: fields.teamId,
            integrationId: connection.integrationId,
            platform: connection.platform,
            apiHost: connection.apiHost,
            repositoryId: fields.repositoryId,
        });
    }

    private async serve(fields: SourceTicketFields, sha: string, signal?: AbortSignal): Promise<{ stream: Readable; contentLength?: number; format: 'tar.gz' | 'zip'; scope: string }> {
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
            if (answer.kind === 'not_found') throw new NotFoundException('The Git platform has no such commit for this repository');
            if (answer.kind === 'refused') throw new ForbiddenException('The Git connection of this repository no longer serves it');
            throw new BadGatewayException('The Git platform did not serve the source archive');
        }
        if (answer.contentLength !== undefined && answer.contentLength > SOURCE_TARBALL_MAX_BYTES) {
            await answer.body.cancel().catch((error: Error) =>
                this.logger.warn({ message: 'Runtime source tarball cancel failed', context: RuntimeSourceTarballUseCase.name, metadata: { ...meta, error: error.name } }),
            );
            throw new BadGatewayException(`The source tarball is larger than ${SOURCE_TARBALL_MAX_BYTES} bytes`);
        }
        this.logger.log({ message: 'Runtime source tarball served', context: RuntimeSourceTarballUseCase.name, metadata: meta });
        // pipeline, not pipe: a platform stream that breaks mid-way ends the response with an error instead of hanging it.
        const stream = cappedStream(SOURCE_TARBALL_MAX_BYTES);
        pipeline(Readable.fromWeb(answer.body as unknown as WebReadableStream<Uint8Array>), stream, (error) => {
            if (error) this.logger.warn({ message: 'Runtime source tarball cut', context: RuntimeSourceTarballUseCase.name, metadata: { ...meta, error: error.name } });
        });
        return { stream, contentLength: answer.contentLength, format: answer.format ?? 'tar.gz', scope: this.scopeOf(fields, answer.connection) };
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
