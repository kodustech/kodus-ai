/**
 * The secret Auth.js encrypts the session cookie with. Kept apart from the
 * Auth.js instance so server code that only needs to read a session cookie
 * (the proxy limiter) does not have to load the providers.
 */
export const authSecret: string | undefined =
    process.env.WEB_NEXTAUTH_SECRET ??
    process.env.NEXTAUTH_SECRET ??
    process.env.AUTH_SECRET ??
    (process.env.NODE_ENV !== "production"
        ? "kodus-web-dev-insecure-secret"
        : undefined);
