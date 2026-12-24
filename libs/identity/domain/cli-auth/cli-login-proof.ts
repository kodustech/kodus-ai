import { createHash, randomBytes, timingSafeEqual } from 'crypto';

/**
 * Proof material for the CLI browser login (RFC 7636 S256 plus a one-time
 * authorization code). The verifier stays in the CLI process; the code only
 * travels through the browser redirect to the CLI's own loopback server.
 */

/** RFC 7636 §4.1: 43-128 unreserved characters. */
const VERIFIER_PATTERN = /^[A-Za-z0-9\-._~]{43,128}$/;
/** 32 bytes in unpadded base64url: an S256 challenge and an auth code. */
const BASE64URL_32_BYTES = /^[A-Za-z0-9_-]{43}$/;

export function isValidCodeChallenge(value: unknown): value is string {
    return typeof value === 'string' && BASE64URL_32_BYTES.test(value);
}

export function s256Challenge(verifier: string): string {
    return createHash('sha256').update(verifier).digest('base64url');
}

export function mintAuthCode(): { code: string; hash: string } {
    const code = randomBytes(32).toString('base64url');
    return { code, hash: hashAuthCode(code) };
}

export function hashAuthCode(code: string): string {
    return createHash('sha256').update(code).digest('hex');
}

export function verifierMatches(
    verifier: unknown,
    challenge: string | null | undefined,
): boolean {
    if (!challenge || typeof verifier !== 'string') return false;
    if (!VERIFIER_PATTERN.test(verifier)) return false;
    return safeEqual(s256Challenge(verifier), challenge);
}

export function authCodeMatches(
    code: unknown,
    storedHash: string | null | undefined,
): boolean {
    if (!storedHash || typeof code !== 'string') return false;
    if (!BASE64URL_32_BYTES.test(code)) return false;
    return safeEqual(hashAuthCode(code), storedHash);
}

function safeEqual(a: string, b: string): boolean {
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    return left.length === right.length && timingSafeEqual(left, right);
}
