import { createHmac, timingSafeEqual } from 'crypto';

// Links we email (confirm the address, reset the password) are JWTs signed
// with the same secret as the session access token, so each carries the
// purpose it was issued for.

export const EMAIL_LINK_PURPOSE = {
    CONFIRM_EMAIL: 'confirm-email',
    RESET_PASSWORD: 'reset-password',
} as const;

export type EmailLinkPurpose =
    (typeof EMAIL_LINK_PURPOSE)[keyof typeof EMAIL_LINK_PURPOSE];

export class EmailLinkPurposeError extends Error {
    constructor() {
        super('Token was not issued for this link');
    }
}

/**
 * Accepts a verified payload only when it was issued for `purpose`.
 *
 * Links mailed before the purpose claim existed carry exactly `{ uuid, email }`
 * and live 24h; they stay valid. A session token always carries `sub` and
 * `aud`, so it is never mistaken for one of them.
 */
export function assertEmailLinkPurpose<T extends Record<string, unknown>>(
    payload: T | null | undefined,
    purpose: EmailLinkPurpose,
): T {
    if (!payload || typeof payload !== 'object') {
        throw new EmailLinkPurposeError();
    }
    if (payload.purpose === purpose) {
        return payload;
    }
    const legacyLink =
        payload.purpose === undefined &&
        payload.sub === undefined &&
        payload.aud === undefined &&
        typeof payload.uuid === 'string' &&
        typeof payload.email === 'string';
    if (legacyLink) {
        return payload;
    }
    throw new EmailLinkPurposeError();
}

/**
 * Ties a password reset link to the password it replaces. The link carries
 * this stamp of the stored hash; once the password changes the stamp no
 * longer matches, so the link works once. An HMAC under the signing secret,
 * so the readable JWT payload never carries any part of the hash itself.
 */
export function passwordStamp(
    secret: string,
    passwordHash: string | null | undefined,
): string {
    return createHmac('sha256', secret)
        .update(`reset-password:${passwordHash ?? ''}`)
        .digest('base64url');
}

export function sameStamp(a: unknown, b: string): boolean {
    if (typeof a !== 'string') {
        return false;
    }
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    return left.length === right.length && timingSafeEqual(left, right);
}
