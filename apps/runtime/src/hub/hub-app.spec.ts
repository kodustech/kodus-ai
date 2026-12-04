import { isInternalRoute } from './hub-app';

describe('isInternalRoute', () => {
    it.each(['/internal', '/internal/', '/internal/health', '/internal?x=1', '/INTERNAL/claims/x/exec', '/Internal/fleet/hosts'])('%s is internal', (url) => {
        expect(isInternalRoute(url)).toBe(true);
    });

    it.each(['/', '/cells/register', '/health', '/internals', '/x/internal', '//internal/health', undefined])('%s is not', (url) => {
        expect(isInternalRoute(url)).toBe(false);
    });
});
