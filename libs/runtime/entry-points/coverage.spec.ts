import { coverageOf, coveredEntryPoint, routeShapeOf, requestMatchesEntryPoint } from './coverage';

describe('entry-point coverage from the observer log (S-32)', () => {
    it('normalizes a concrete path like the cell observer', () => {
        expect(routeShapeOf('/orders/42')).toBe('/orders/:id');
        expect(routeShapeOf('/users/3f2a1c9e-1b2c-4d5e-8f90-123456789abc/cart?x=1')).toBe('/users/:id/cart');
        expect(routeShapeOf('/files/deadbeefdeadbeef00')).toBe('/files/:id');
        expect(routeShapeOf('/users/alice')).toBe('/users/alice');
    });

    it('matches a declared route segment by segment; a param takes any one segment', () => {
        expect(requestMatchesEntryPoint('GET /orders/:orderId', { method: 'GET', route: '/orders/:id' })).toBe(true);
        expect(requestMatchesEntryPoint('GET /users/{name}', { method: 'get', route: '/users/alice' })).toBe(true);
        expect(requestMatchesEntryPoint('GET /blog/[slug]', { method: 'GET', route: '/blog/hello' })).toBe(true);
        expect(requestMatchesEntryPoint('POST /orders', { method: 'GET', route: '/orders' })).toBe(false);
        expect(requestMatchesEntryPoint('GET /orders/:id', { method: 'GET', route: '/orders' })).toBe(false);
        expect(requestMatchesEntryPoint('GET /orders/:id', { method: 'GET', route: '/orders/:id/items' })).toBe(false);
        expect(requestMatchesEntryPoint('GET /orders', { method: 'GET', route: '/health' })).toBe(false);
        expect(requestMatchesEntryPoint('worker:src/jobs/sync.ts', { method: 'GET', route: '/' })).toBe(false);
    });

    it('matches a route served below a mount it does not declare (demo-immich, demo-directus)', () => {
        // Nest @Controller('server') under setGlobalPrefix('api'); an Express router mounted at /server.
        expect(requestMatchesEntryPoint('GET /server/about', { method: 'GET', route: '/api/server/about' })).toBe(true);
        expect(requestMatchesEntryPoint('GET /info', { method: 'GET', route: '/server/info' })).toBe(true);
        expect(requestMatchesEntryPoint('GET /users/:id', { method: 'GET', route: '/api/v1/users/:id' })).toBe(true);
        // At most two leading segments, the tail must match whole, and a declaration without a literal never matches by its tail.
        expect(requestMatchesEntryPoint('GET /info', { method: 'GET', route: '/a/b/c/info' })).toBe(false);
        expect(requestMatchesEntryPoint('GET /info', { method: 'GET', route: '/server/info/extra' })).toBe(false);
        expect(requestMatchesEntryPoint('GET /', { method: 'GET', route: '/api/anything' })).toBe(false);
        expect(requestMatchesEntryPoint('GET /:id', { method: 'GET', route: '/server/:id' })).toBe(false);
        expect(requestMatchesEntryPoint('POST /info', { method: 'GET', route: '/server/info' })).toBe(false);
    });

    it('strips a Firebase emulator prefix (/<project>/<region>/<function>) only when segment 2 is a cloud region', () => {
        const post = (route: string) => requestMatchesEntryPoint('POST /stock-checks', { method: 'POST', route });
        expect(post('/demo-project/us-central1/orders-api/stock-checks')).toBe(true);
        expect(post('/demo-project/southamerica-east1/orders-api/stock-checks')).toBe(true);
        expect(post('/demo-project/europe-west1/orders-api/stock-checks')).toBe(true);
        // A router mounted under a prefix inside the function keeps the existing mount tolerance on the remainder.
        expect(post('/demo-project/us-central1/orders-api/v1/stock-checks')).toBe(true);
        expect(post('/demo-project/us-central1/orders-api/a/b/c/stock-checks')).toBe(false);
        expect(post('/demo-project/us-central1/orders-api/stock-checks/extra')).toBe(false);
        expect(requestMatchesEntryPoint('GET /orders/:id', { method: 'GET', route: '/demo-project/us-central1/orders-api/orders/:id' })).toBe(true);
        // Segment 2 is not a region: no prefix is stripped, so the 3-segment prefix stays an unseen mount.
        expect(post('/demo-project/notaregion/orders-api/stock-checks')).toBe(false);
        expect(requestMatchesEntryPoint('GET /info', { method: 'GET', route: '/a/b/c/info' })).toBe(false);
        // Segment 1 is not a project id.
        expect(post('/x/us-central1/orders-api/stock-checks')).toBe(false);
        expect(post('/Demo_Project/us-central1/orders-api/stock-checks')).toBe(false);
    });

    it('does not read a version-like segment (api-v2, pre-v1) as an emulator region', () => {
        const list = (route: string) => requestMatchesEntryPoint('GET /list', { method: 'GET', route });
        expect(list('/products/api-v2/x/list')).toBe(false);
        expect(list('/products/pre-v1/x/list')).toBe(false);
        expect(list('/products/us-central1/x/list')).toBe(true);
        expect(list('/products/southamerica-east1/x/list')).toBe(true);
        expect(list('/products/europe-west1/x/list')).toBe(true);
        expect(list('/products/asia-northeast1/x/list')).toBe(true);
    });

    const ids = ['POST /orders', 'GET /orders/:id'];
    const sent = (method: string, route: string) => [{ method, route }];

    it('a probe labelled POST /orders that only sent GET /health covers nothing', () => {
        expect(coveredEntryPoint('POST /orders', ids, { base: sent('GET', '/health'), pr: sent('GET', '/health') })).toBe('unmapped');
    });

    it('keeps the label when both sides back it, and corrects it when the log shows another diff route', () => {
        expect(coveredEntryPoint('POST /orders', ids, { base: sent('POST', '/orders'), pr: sent('POST', '/orders') })).toBe('POST /orders');
        expect(coveredEntryPoint('POST /orders', ids, { base: sent('GET', '/orders/:id'), pr: sent('GET', '/orders/:id') })).toBe('GET /orders/:id');
    });

    it('needs the request on both sides', () => {
        expect(coveredEntryPoint('POST /orders', ids, { base: sent('POST', '/orders'), pr: [] })).toBe('unmapped');
        expect(coveredEntryPoint('POST /orders', ids, { base: [], pr: sent('POST', '/orders') })).toBe('unmapped');
    });

    it("takes main's log alone when the PR's app crashed on every round (QA 2026-12-13), never with no request on main", () => {
        expect(coveredEntryPoint('POST /orders', ids, { base: sent('POST', '/orders'), pr: [] }, { prCrashed: true })).toBe('POST /orders');
        expect(coveredEntryPoint('POST /orders', ids, { base: [], pr: [] }, { prCrashed: true })).toBe('unmapped');
    });

    it('takes the route asked for whole before one matched below a mount, whatever their order', () => {
        const api = sent('GET', '/api/reports');
        expect(coveredEntryPoint('unmapped:src/reader.ts', ['GET /reports', 'GET /api/reports'], { base: api, pr: api })).toBe('GET /api/reports');
        expect(coveredEntryPoint('unmapped:src/reader.ts', ['GET /reports'], { base: api, pr: api })).toBe('GET /reports');
    });

    it('covers a diff route only when both sides logged the emulator path; unmapped when only one side did', () => {
        const emu = sent('POST', '/demo-project/us-central1/orders-api/stock-checks');
        const eids = ['POST /stock-checks'];
        expect(coveredEntryPoint('POST /stock-checks', eids, { base: emu, pr: emu })).toBe('POST /stock-checks');
        expect(coveredEntryPoint('POST /stock-checks', eids, { base: emu, pr: [] })).toBe('unmapped');
        expect(coveredEntryPoint('POST /stock-checks', eids, { base: [], pr: emu })).toBe('unmapped');
        const odd = sent('POST', '/demo-project/notaregion/orders-api/stock-checks');
        expect(coveredEntryPoint('POST /stock-checks', eids, { base: emu, pr: odd })).toBe('unmapped');
    });
});

describe('coverageOf: a probe that writes in its given requests and reads the effect', () => {
    const ids = ['POST /reconcile', 'POST /login'];
    const round = (side: 'base' | 'pr', writes: string[], own = '/logs') => ({ side, requests: [{ method: 'GET', route: own }], givenWrites: writes.map((route) => ({ method: 'POST', route })) });
    const both = (writes: string[], own?: string) => [round('base', writes, own), round('pr', writes, own)];

    it('tests the route it was planned for', () => {
        expect(coverageOf('POST /reconcile', ids, both(['/finance-api/reconcile']), 'finding')).toBe('POST /reconcile');
    });

    it('does not test a route it only passed through, nor one written to on one side', () => {
        expect(coverageOf('unmapped:src/a.ts', ids, both(['/login']), 'finding')).toBe('unmapped');
        expect(coverageOf('POST /reconcile', ids, both(['/login']), 'finding')).toBe('unmapped');
        expect(coverageOf('POST /reconcile', ids, [round('base', ['/reconcile']), round('pr', [])], 'finding')).toBe('unmapped');
        expect(coverageOf('POST /other', ids, both(['/other']), 'finding')).toBe('unmapped');
    });

    it('settles nothing when both answers are the same: it may not read the effect at all', () => {
        expect(coverageOf('POST /login', ids, both(['/login'], '/health'), 'not_reproduced')).toBe('unmapped');
        expect(coverageOf('POST /login', ids, both(['/login'], '/health'), 'pre_existing')).toBe('unmapped');
    });

    it('keeps a probe with no conclusion on its route, so another probe does not settle it alone', () => {
        expect(coverageOf('POST /reconcile', ids, both(['/reconcile']), 'inconclusive')).toBe('POST /reconcile');
    });

    it("takes the probe's own request first", () => {
        expect(coverageOf('POST /reconcile', ['GET /logs', ...ids], both(['/reconcile']), 'finding')).toBe('GET /logs');
    });
});
