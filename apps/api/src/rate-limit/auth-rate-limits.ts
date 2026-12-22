export interface AuthRateLimitRule {
    /** Requests one client may make in the window; the next gets a 429. */
    limit: number;
    ttlMs: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * Per client address and per route. Generous where a whole office behind
 * one NAT signs in at once; tight where each call mails someone or writes a
 * row nobody asked for. A blocked client waits out the rest of its window.
 */
export const AUTH_RATE_LIMITS = {
    login: { limit: 30, ttlMs: MINUTE },
    // Server-side session refreshes from the web app are not counted
    // (client-ip.ts, `internal`); this bounds a client calling it directly.
    refresh: { limit: 60, ttlMs: MINUTE },
    signUp: { limit: 20, ttlMs: HOUR },
    forgotPassword: { limit: 10, ttlMs: HOUR },
    resetPassword: { limit: 20, ttlMs: 15 * MINUTE },
    resendEmail: { limit: 10, ttlMs: HOUR },
    // Each call stores a WebAuthn challenge; the sign-in page asks for one
    // on every load, for passkey autofill.
    passkeySignInOptions: { limit: 30, ttlMs: MINUTE },
    passkeySignInVerify: { limit: 30, ttlMs: MINUTE },
} as const satisfies Record<string, AuthRateLimitRule>;
