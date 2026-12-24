import { methodsReaching, routeServesPath } from './route-table.shared';

describe('route table helpers', () => {
    it('a route serves a path segment by segment, a parameter standing for one segment', () => {
        expect(routeServesPath('/user/:id', '/user/email')).toBe(true);
        expect(routeServesPath('/user/:id', '/user/invite/complete')).toBe(
            false,
        );
        expect(routeServesPath('/user/:id/token', '/user/email')).toBe(false);
        expect(routeServesPath('/auth/signUp', '/auth/signup')).toBe(true);
        expect(routeServesPath('/:a/:b', '/health/live')).toBe(true);
        expect(routeServesPath('/files/*', '/files/a/b')).toBe(true);
        expect(routeServesPath('/health', '/health/live')).toBe(false);
    });

    it('a GET handler also answers HEAD, and an ALL handler every method', () => {
        expect(methodsReaching('GET')).toEqual(['GET', 'HEAD']);
        expect(methodsReaching('POST')).toEqual(['POST']);
        expect(methodsReaching('ALL')).toContain('DELETE');
    });
});
