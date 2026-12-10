// The source ticket of an org connected with a personal access token: a PAT is
// not narrowed to one repository, so it never leaves the product. The Runtime
// receives this ticket in its place, and the worker redeems it at the product
// for the commit's tarball (POST SOURCE_REDEEM_PATH). Only a holder of the
// product's seal key can mint one, so the ticket itself is the credential of
// that route. It carries no secret.

import { z } from 'zod';

import { openSecret, sealSecret, SealedSecretError } from './sealed-secret';

export const SOURCE_TICKET_PREFIX = 'kodus-source:v1:';

/** The product route that redeems a ticket, relative to the product base URL. */
export const SOURCE_REDEEM_PATH = 'internal/runtime/source-tarball';

/** As long as a GitHub installation token, the download token it stands in for. */
export const SOURCE_TICKET_TTL_MS = 3_600_000;

/** The largest tarball the product streams and the cell extracts. */
export const SOURCE_TARBALL_MAX_BYTES = 2 * 1024 ** 3;

/** The seal's associated data: a ticket opens only as a ticket, never as another sealed token. */
const TICKET_BINDING = 'runtime-source-ticket';

export const SourceTicketFieldsSchema = z
    .object({
        v: z.literal(1),
        organizationId: z.string().min(1),
        teamId: z.string().min(1),
        repositoryId: z.string().min(1),
        repositoryName: z.string().min(1),
        expiresAt: z.string().datetime(),
    })
    .strict();

export type SourceTicketFields = z.infer<typeof SourceTicketFieldsSchema>;

export type SourceTicketErrorReason = 'malformed' | 'expired';

export class SourceTicketError extends Error {
    constructor(readonly reason: SourceTicketErrorReason, message: string) {
        super(`source ticket: ${message}`);
        this.name = 'SourceTicketError';
    }
}

export function isSourceTicket(value: unknown): value is string {
    return typeof value === 'string' && value.startsWith(SOURCE_TICKET_PREFIX);
}

export function mintSourceTicket(fields: Omit<SourceTicketFields, 'v'>, key: Buffer): string {
    const payload = SourceTicketFieldsSchema.parse({ v: 1, ...fields });
    return SOURCE_TICKET_PREFIX + sealSecret(JSON.stringify(payload), key, TICKET_BINDING);
}

/** The fields of a ticket this key sealed and that has not expired at `now`; anything else throws SourceTicketError. */
export function openSourceTicket(ticket: string, key: Buffer, now: Date): SourceTicketFields {
    if (!isSourceTicket(ticket)) throw new SourceTicketError('malformed', 'not a source ticket');
    let plain: string;
    try {
        plain = openSecret(ticket.slice(SOURCE_TICKET_PREFIX.length), key, TICKET_BINDING);
    } catch (error) {
        if (error instanceof SealedSecretError) throw new SourceTicketError('malformed', 'does not open with this key');
        throw error;
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(plain);
    } catch {
        throw new SourceTicketError('malformed', 'not JSON');
    }
    const fields = SourceTicketFieldsSchema.safeParse(parsed);
    if (!fields.success) throw new SourceTicketError('malformed', 'unexpected fields');
    if (Date.parse(fields.data.expiresAt) <= now.getTime()) throw new SourceTicketError('expired', 'expired');
    return fields.data;
}
