/**
 * Routes the global session guard lets through without a session, beside the
 * handlers marked `@Public()`.
 *
 * An entry is a method and an exact path: another method on the same path, or
 * a parameter route that happens to serve it, still asks for a session. A new
 * public route is marked `@Public()` on its handler; this list is pinned by
 * apps/api/src/controllers/__tests__/session-exempt-routes.spec.ts.
 */
export const SESSION_EXEMPT_ROUTES: ReadonlyArray<`${'GET' | 'POST'} /${string}`> =
    [
        'GET /health',
        'GET /health/ready',
        'GET /health/simple',
        'GET /health/live',
        'GET /health/serving',
        'POST /auth/refresh',
        'POST /auth/login',
        'POST /auth/signup',
        'POST /auth/forgot-password',
        'POST /auth/reset-password',
        'POST /auth/oauth',
        'POST /auth/resend-email',
        'GET /user/email',
        'GET /user/invite',
        'POST /user/invite/complete-invitation',
        'GET /github/integration',
        'POST /github/webhook',
        'POST /gitlab/webhook',
        'POST /bitbucket/webhook',
        'POST /azure-repos/webhook',
        'POST /forgejo/webhook',
        'POST /user-log/status-change',
        'GET /kody-rules/find-library-kody-rules',
        'GET /kody-rules/find-library-kody-rules-buckets',
        'POST /cli/trial/review',
        'GET /cli/validate-key',
        'POST /cli/validate-key',
        'POST /cli/review',
        'GET /pull-requests/cli/suggestions',
        'POST /pull-requests/cli/suggestions',
        'GET /pull-requests/suggestions',
    ];

const EXEMPT = new Set<string>(SESSION_EXEMPT_ROUTES);

/**
 * Whether a request is one of the exempt routes. A HEAD request is answered by
 * the GET handler of its path, so it follows the GET entry.
 */
export function isSessionExemptRoute(
    method: string | undefined,
    path: string | undefined,
): boolean {
    if (typeof method !== 'string' || typeof path !== 'string') {
        return false;
    }
    const verb = method.toUpperCase();
    return EXEMPT.has(`${verb === 'HEAD' ? 'GET' : verb} ${path}`);
}
