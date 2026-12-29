// The source ticket of an org connected with a personal access token: a PAT is
// not narrowed to one repository, so it never leaves the product. The Runtime
// receives this ticket in its place, and the worker redeems it at the product
// for the commit's tarball (POST SOURCE_REDEEM_PATH). Only a holder of the
// product's seal key can mint one, so the ticket itself is the credential of
// that route. It carries no secret.

import { createHmac, hkdfSync } from 'node:crypto';

import { z } from 'zod';

import { openSecret, sealSecret, SealedSecretError } from './sealed-secret';

export const SOURCE_TICKET_PREFIX = 'kodus-source:v1:';

/** The product route that redeems a ticket, relative to the product base URL. */
export const SOURCE_REDEEM_PATH = 'internal/runtime/source-tarball';

/**
 * The product route that checks a ticket and answers its source scope without
 * calling the forge (`200 { scope }`), relative to the product base URL. Same
 * body as SOURCE_REDEEM_PATH.
 */
export const SOURCE_AUTHORIZE_PATH = 'internal/runtime/source-tarball/authorize';

/** The product route that answers the forge's own signed archive URL of the ticket's commit, when it has one (no bytes). */
export const SOURCE_LINK_PATH = 'internal/runtime/source-tarball/link';

/** The redeem response header that carries the source scope of the tarball served. */
export const SOURCE_SCOPE_HEADER = 'x-kodus-source-scope';

/** As long as a GitHub installation token, the download token it stands in for. */
export const SOURCE_TICKET_TTL_MS = 3_600_000;

/** The largest tarball the product streams and the cell extracts. */
export const SOURCE_TARBALL_MAX_BYTES = 2 * 1024 ** 3;

/** The seal's associated data: a ticket opens only as a ticket, never as another sealed token. */
const TICKET_BINDING = 'runtime-source-ticket';

/** HKDF info of the ticket subkey: tickets never share a key with the other secrets sealed under the seal key. */
export const SOURCE_TICKET_KEY_INFO = 'runtime-source-ticket/v1';

/**
 * The key tickets are sealed with: HKDF-SHA256 of the product's seal key, info
 * SOURCE_TICKET_KEY_INFO, no salt. A ticket sealed with the seal key itself
 * does not open.
 */
export function sourceTicketKey(sealKey: Buffer): Buffer {
    return Buffer.from(hkdfSync('sha256', sealKey, Buffer.alloc(0), SOURCE_TICKET_KEY_INFO, 32));
}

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

/** A ticket sealed with the ticket subkey of `sealKey` (sourceTicketKey). */
export function mintSourceTicket(fields: Omit<SourceTicketFields, 'v'>, sealKey: Buffer): string {
    const payload = SourceTicketFieldsSchema.parse({ v: 1, ...fields });
    return SOURCE_TICKET_PREFIX + sealSecret(JSON.stringify(payload), sourceTicketKey(sealKey), TICKET_BINDING);
}

/** The fields of a ticket the subkey of `sealKey` sealed and that has not expired at `now`; anything else throws SourceTicketError. */
export function openSourceTicket(ticket: string, sealKey: Buffer, now: Date): SourceTicketFields {
    if (!isSourceTicket(ticket)) throw new SourceTicketError('malformed', 'not a source ticket');
    let plain: string;
    try {
        plain = openSecret(ticket.slice(SOURCE_TICKET_PREFIX.length), sourceTicketKey(sealKey), TICKET_BINDING);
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

/** HKDF info of the scope subkey: the scope never shares a key with tickets or other sealed secrets. */
export const SOURCE_SCOPE_KEY_INFO = 'runtime-source-scope/v1';

/** What a staged source belongs to: the org, the team, its Git connection, the forge host and the repository. */
export interface SourceScopeParts {
    organizationId: string;
    teamId: string;
    integrationId: string;
    /** 'github' for now. */
    platform: string;
    /** The connection's API host: api.github.com or the GHES host. */
    apiHost: string;
    repositoryId: string;
}

/**
 * The opaque scope a staged source is stored under: 32 lowercase hex of
 * HMAC-SHA256(HKDF-SHA256(sealKey, SOURCE_SCOPE_KEY_INFO), parts joined by
 * '\n'). Only the product computes it; it leaks no id, and two sources differ
 * in scope as soon as one part differs.
 */
export function sourceScope(sealKey: Buffer, parts: SourceScopeParts): string {
    const key = Buffer.from(hkdfSync('sha256', sealKey, Buffer.alloc(0), SOURCE_SCOPE_KEY_INFO, 32));
    const message = [parts.organizationId, parts.teamId, parts.integrationId, parts.platform, parts.apiHost.toLowerCase(), parts.repositoryId].join('\n');
    return createHmac('sha256', key).update(message).digest('hex').slice(0, 32);
}

/** The identity the worker expects the ticket to carry (decision 1). */
export interface SourceExpectedIdentity {
    organizationId: string;
    repositoryId?: string;
    repositoryName?: string;
}

/**
 * Which part of the expected identity the ticket does not carry, or null when
 * it matches: the organization always, the repository id and name when given
 * (the name case-insensitive). A mismatch means an upstream bug mixed tickets.
 */
export function sourceIdentityMismatch(fields: SourceTicketFields, expected: SourceExpectedIdentity): 'organization' | 'repository_id' | 'repository_name' | null {
    if (fields.organizationId !== expected.organizationId) return 'organization';
    if (expected.repositoryId !== undefined && fields.repositoryId !== expected.repositoryId) return 'repository_id';
    if (expected.repositoryName !== undefined && fields.repositoryName.toLowerCase() !== expected.repositoryName.toLowerCase()) return 'repository_name';
    return null;
}
