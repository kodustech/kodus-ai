import { JwtAuthGuard } from '@libs/identity/infrastructure/adapters/services/auth/jwt-auth.guard';
import {
    SESSION_EXEMPT_ROUTES,
    isSessionExemptRoute,
} from '@libs/identity/infrastructure/adapters/services/auth/session-exempt-routes';

import {
    collectRouteTable,
    methodsReaching,
    routeServesPath,
    RouteEntry,
} from './route-table.shared';

/**
 * Guard-rail for the routes the global session guard serves without a
 * session. A handler is public in one of two ways: `@Public()` on it (or on
 * its class), or an entry of SESSION_EXEMPT_ROUTES, which names a method and
 * an exact path.
 *
 * The list is pinned here, every entry must name a route that exists, and
 * every other route that shares an exempt path (another method, or a
 * parameter route that also serves it) must be written down below and must
 * ask for a session. Adding a route under an exempt path therefore fails this
 * spec until someone decides which of the two it is.
 */

const PINNED_EXEMPTIONS = [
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

/**
 * Routes that serve an exempt path without being the exemption: `<method>
 * <request path> <- <route>`. Each one asks for a session.
 */
const SESSION_ROUTES_ON_AN_EXEMPT_PATH = [
    'PATCH /user/email <- PATCH /user/:targetUserId',
    'PATCH /user/invite <- PATCH /user/:targetUserId',
];

const SESSION = Symbol('session check');

function verdictOf(
    route: Pick<RouteEntry, 'isPublic'>,
    method: string,
    path: string,
): 'open' | 'session' {
    const guard = new JwtAuthGuard({
        getAllAndOverride: () => route.isPublic,
    } as any);
    const context: any = {
        getType: () => 'http',
        getHandler: () => () => undefined,
        getClass: () => class {},
        switchToHttp: () => ({ getRequest: () => ({ method, path }) }),
    };
    const result = guard.handleHttpRequest(context) as unknown;
    if (result === true) return 'open';
    if (result === SESSION) return 'session';
    throw new Error(`unexpected guard result for ${method} ${path}`);
}

const exemptPaths = [
    ...new Set(SESSION_EXEMPT_ROUTES.map((entry) => entry.split(' ')[1])),
];

describe('routes served without a session', () => {
    const routes = collectRouteTable();

    beforeEach(() => {
        // The session check itself (passport) is not under test: a request
        // that reaches it is one that needs a session.
        jest.spyOn(
            Object.getPrototypeOf(JwtAuthGuard.prototype),
            'canActivate',
        ).mockReturnValue(SESSION as any);
    });

    afterEach(() => jest.restoreAllMocks());

    it('reads the controllers of the apps behind the guard', () => {
        expect(routes.length).toBeGreaterThan(300);
        expect(routes.some((r) => r.key.startsWith('apps/webhooks/'))).toBe(
            true,
        );
        expect(routes.some((r) => r.key.startsWith('libs/'))).toBe(true);
    });

    it('the exemptions are a method and an exact path each, and they are these', () => {
        expect([...SESSION_EXEMPT_ROUTES]).toEqual(PINNED_EXEMPTIONS);
        for (const entry of SESSION_EXEMPT_ROUTES) {
            expect(entry).toMatch(/^(GET|POST) \/[A-Za-z0-9\-/]+$/);
        }
    });

    it('every exemption names a route that exists with that method at that path', () => {
        const orphans = SESSION_EXEMPT_ROUTES.filter((entry) => {
            const [method, path] = entry.split(' ');
            return !routes.some(
                (route) =>
                    route.method === method &&
                    route.path.toLowerCase() === path.toLowerCase(),
            );
        });
        expect(orphans).toEqual([]);
    });

    it('an exempt route is served without a session, with GET or HEAD when it is a GET', () => {
        for (const entry of SESSION_EXEMPT_ROUTES) {
            const [method, path] = entry.split(' ');
            expect(verdictOf({ isPublic: false }, method, path)).toBe('open');
            expect(verdictOf({ isPublic: false }, 'HEAD', path)).toBe(
                SESSION_EXEMPT_ROUTES.includes(`GET ${path}` as any)
                    ? 'open'
                    : 'session',
            );
        }
    });

    it('another method on an exempt path asks for a session', () => {
        for (const path of exemptPaths) {
            for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
                const expected = SESSION_EXEMPT_ROUTES.includes(
                    `${method} ${path}` as any,
                )
                    ? 'open'
                    : 'session';
                expect(
                    `${method} ${path} ${verdictOf({ isPublic: false }, method, path)}`,
                ).toBe(`${method} ${path} ${expected}`);
            }
        }
    });

    it('a path is exempt only when it is the exact one: no prefix, no trailing part', () => {
        expect(
            verdictOf({ isPublic: false }, 'GET', '/auth/sso/anything'),
        ).toBe('session');
        expect(verdictOf({ isPublic: false }, 'POST', '/auth/login/x')).toBe(
            'session',
        );
        expect(verdictOf({ isPublic: false }, 'GET', '/health/')).toBe(
            'session',
        );
        expect(isSessionExemptRoute(undefined, '/health')).toBe(false);
        expect(isSessionExemptRoute('GET', undefined)).toBe(false);
        expect(isSessionExemptRoute(['GET'] as any, '/health')).toBe(false);
    });

    it('a handler marked @Public() is served without a session whatever its path', () => {
        expect(verdictOf({ isPublic: true }, 'DELETE', '/anything/else')).toBe(
            'open',
        );
    });

    it('every other route that serves an exempt path is written down and asks for a session', () => {
        const sharing: string[] = [];

        for (const route of routes) {
            for (const path of exemptPaths) {
                if (!routeServesPath(route.path, path)) continue;
                const isTheStaticRoute =
                    route.path.toLowerCase() === path.toLowerCase();

                for (const method of methodsReaching(route.method)) {
                    const exempt = isSessionExemptRoute(method, path);
                    if (exempt && isTheStaticRoute) continue; // the exemption itself

                    sharing.push(
                        `${method} ${path} <- ${route.method} ${route.path}`,
                    );

                    // A parameter route must never inherit an exemption, and
                    // another method is exempt only through its own mark.
                    if (!route.isPublic) {
                        expect(
                            `${method} ${path} <- ${route.method} ${route.path}: ${verdictOf(route, method, path)}`,
                        ).toBe(
                            `${method} ${path} <- ${route.method} ${route.path}: session`,
                        );
                    }
                }
            }
        }

        expect(sharing.sort()).toEqual(
            [...SESSION_ROUTES_ON_AN_EXEMPT_PATH].sort(),
        );
    });
});
