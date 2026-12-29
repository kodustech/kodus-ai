import type { Probe } from '@libs/runtime/probe/probe.schema';

import { captureFrom, type Given, givenProbeOf, givenProblem, GivenSchema, probeWithGiven } from './probe-given';

const probe = (path = '/api/stock-checks', body = '{"productIds":["{{product_id}}"]}'): Probe => ({
    id: 'stock-check-no-description',
    spec: { kind: 'http', target: { service: 'api', port: 3000 }, method: 'POST', path, headers: { 'Content-Type': 'application/json' }, body, timeoutMs: 10_000 },
    origin: 'agent',
    purpose: 'a stock check for a product without a description',
    expected: '200',
    compare: ['status', 'json'],
});

const createProduct: Given = [{ method: 'POST', path: '/api/products', headers: { 'Content-Type': 'application/json' }, body: '{"name":"Mug"}', capture: { product_id: '$.id' } }];

describe('given requests (probe-given.ts)', () => {
    it('accept a create request whose captured id the probe uses', () => {
        expect(GivenSchema.safeParse(createProduct).success).toBe(true);
        expect(givenProblem(createProduct, probe())).toBeUndefined();
    });

    it('refuse a probe that uses a name no given request captures', () => {
        expect(givenProblem([{ method: 'POST', path: '/api/products', headers: { 'Content-Type': 'application/json' }, body: '{}' }], probe())).toContain('{{product_id}}');
    });

    it('refuse a given request that uses a name only a later one captures', () => {
        const given: Given = [{ method: 'GET', path: '/api/products/{{product_id}}' }, ...createProduct];
        expect(givenProblem(given, probe())).toContain('given[0]');
    });

    it('refuse a capture path outside the subset and a body without its Content-Type', () => {
        expect(givenProblem([{ ...createProduct[0], capture: { product_id: 'id' } }], probe())).toContain('JSON path');
        expect(givenProblem([{ method: 'POST', path: '/api/products', body: '{}', capture: { product_id: '$.id' } }], probe())).toContain('Content-Type');
    });

    it('refuse a capture path that names the answer as $.json, with the path that reads it: the path starts at the JSON body', () => {
        const prefixed = givenProblem([{ ...createProduct[0], capture: { product_id: '$.json.data.id' } }], probe());
        expect(prefixed).toBe('given[0].capture.product_id: "$.json.data.id" reads a key named json; a capture path starts at the answer\'s JSON body, so write "$.data.id"');
        expect(givenProblem([{ ...createProduct[0], capture: { product_id: '$.json' } }], probe())).toBe('given[0].capture.product_id: "$.json" reads a key named json; a capture path starts at the answer\'s JSON body, so write "$"');
        // The same path read the way the prompt shows it does capture: the refusal is exactly the miss it prevents.
        expect(captureFrom({ ...createProduct[0], capture: { product_id: '$.json.data.id' } }, '{"data":{"id":"p1"}}')).toEqual({ missing: 'product_id' });
        expect(captureFrom({ ...createProduct[0], capture: { product_id: '$.data.id' } }, '{"data":{"id":"p1"}}')).toEqual({ vars: { product_id: 'p1' } });
        // A key that only starts with json is a key like any other.
        expect(givenProblem([{ ...createProduct[0], capture: { product_id: '$.jsonId' } }], probe())).toBeUndefined();
    });

    it('refuse given requests before a probe that is not http', () => {
        const browser: Probe = { ...probe(), spec: { kind: 'browser', steps: [{ goto: '/' }, { screenshot: 'home' }], viewport: { width: 800, height: 600 }, timeoutMs: 10_000 } };
        expect(givenProblem(createProduct, browser)).toContain('http probe only');
    });

    it('hold at most five requests', () => {
        expect(GivenSchema.safeParse(Array.from({ length: 6 }, () => createProduct[0])).success).toBe(false);
    });

    it('send each given request on the probe\'s own target and timeout, with an id of its own', () => {
        const sent = givenProbeOf(probe(), createProduct, 0, {});
        expect(sent).toMatchObject({ id: 'stock-check-no-description:given0', spec: { kind: 'http', target: { service: 'api', port: 3000 }, method: 'POST', path: '/api/products', timeoutMs: 10_000 } });
    });

    it('capture a string or a number at the path, and nothing from a body that is not JSON or lacks it', () => {
        expect(captureFrom(createProduct[0], '{"id":"p_1"}')).toEqual({ vars: { product_id: 'p_1' } });
        expect(captureFrom(createProduct[0], '{"id":42}')).toEqual({ vars: { product_id: '42' } });
        expect(captureFrom(createProduct[0], '<html>')).toEqual({ missing: 'product_id' });
        // A route that answers a bare token: the whole text is the value, under `$` only.
        const bare = { ...createProduct[0], capture: { token: '$' } };
        expect(captureFrom(bare, 'eyJh.eyJz.c2ln\n')).toEqual({ vars: { token: 'eyJh.eyJz.c2ln' } });
        expect(captureFrom(createProduct[0], 'eyJh.eyJz.c2ln')).toEqual({ missing: 'product_id' });
        for (const body of ['', '<html></html>', 'two\nlines', 'x'.repeat(5_000)]) expect(captureFrom(bare, body)).toEqual({ missing: 'token' });
        expect(captureFrom(bare, '[redacted:jwt]')).toEqual({ masked: 'token' });
        expect(captureFrom(createProduct[0], '{"data":{"id":"p_1"}}')).toEqual({ missing: 'product_id' });
        expect(captureFrom(createProduct[0], '{"id":{"nested":true}}')).toEqual({ missing: 'product_id' });
    });

    // Behavior: a probe behind a login makes its own account, and the session token (a signed one is longer than an id) reaches its header.
    it('sign up, sign in and carry the session token in the header of the probe', () => {
        const json = { 'Content-Type': 'application/json' };
        const auth = { Authorization: 'Bearer {{token}}' };
        const account = '{"email":"probe@example.com","password":"Example-Passw0rd"}';
        const given: Given = [
            { method: 'POST', path: '/auth/sign-up', headers: json, body: account },
            { method: 'POST', path: '/auth/login', headers: json, body: account, capture: { token: '$.data.accessToken' } },
            { method: 'POST', path: '/teams', headers: { ...json, ...auth }, body: '{"name":"A"}', capture: { team_id: '$.id' } },
            { method: 'POST', path: '/teams/{{team_id}}/keys', headers: { ...json, ...auth }, body: '{}' },
        ];
        expect(GivenSchema.safeParse(given).success).toBe(true);
        const signedIn: Probe = { ...probe(), spec: { kind: 'http', target: { service: 'api', port: 3000 }, method: 'GET', path: '/settings', headers: auth, timeoutMs: 10_000 } };
        expect(givenProblem(given, signedIn)).toBeUndefined();
        const token = `h.${'c'.repeat(900)}.s`;
        const captured = captureFrom(given[1], JSON.stringify({ data: { accessToken: token } }));
        expect(captured).toEqual({ vars: { token } });
        expect(probeWithGiven(signedIn, { token })?.spec).toMatchObject({ headers: { Authorization: `Bearer ${token}` } });
        expect(captureFrom(given[1], JSON.stringify({ data: { accessToken: 'x'.repeat(5_000) } }))).toEqual({ missing: 'token' });
    });

    it('write the captured value URL-encoded in a path and as it is in a body', () => {
        const filled = probeWithGiven(probe('/api/products/{{product_id}}/stock'), { product_id: 'a b/c' });
        expect(filled?.spec).toMatchObject({ path: '/api/products/a%20b%2Fc/stock', body: '{"productIds":["a b/c"]}' });
    });

    it('never send a probe with a name left unfilled', () => {
        expect(probeWithGiven(probe(), {})).toBeUndefined();
    });
});
