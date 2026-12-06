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

    it('refuse given requests before a probe that is not http', () => {
        const browser: Probe = { ...probe(), spec: { kind: 'browser', steps: [{ goto: '/' }, { screenshot: 'home' }], viewport: { width: 800, height: 600 }, timeoutMs: 10_000 } };
        expect(givenProblem(createProduct, browser)).toContain('http probe only');
    });

    it('hold at most three requests', () => {
        expect(GivenSchema.safeParse([...createProduct, ...createProduct, ...createProduct, ...createProduct]).success).toBe(false);
    });

    it('send each given request on the probe\'s own target and timeout, with an id of its own', () => {
        const sent = givenProbeOf(probe(), createProduct, 0, {});
        expect(sent).toMatchObject({ id: 'stock-check-no-description:given0', spec: { kind: 'http', target: { service: 'api', port: 3000 }, method: 'POST', path: '/api/products', timeoutMs: 10_000 } });
    });

    it('capture a string or a number at the path, and nothing from a body that is not JSON or lacks it', () => {
        expect(captureFrom(createProduct[0], '{"id":"p_1"}')).toEqual({ vars: { product_id: 'p_1' } });
        expect(captureFrom(createProduct[0], '{"id":42}')).toEqual({ vars: { product_id: '42' } });
        expect(captureFrom(createProduct[0], '<html>')).toEqual({ missing: 'product_id' });
        expect(captureFrom(createProduct[0], '{"data":{"id":"p_1"}}')).toEqual({ missing: 'product_id' });
        expect(captureFrom(createProduct[0], '{"id":{"nested":true}}')).toEqual({ missing: 'product_id' });
    });

    it('write the captured value URL-encoded in a path and as it is in a body', () => {
        const filled = probeWithGiven(probe('/api/products/{{product_id}}/stock'), { product_id: 'a b/c' });
        expect(filled?.spec).toMatchObject({ path: '/api/products/a%20b%2Fc/stock', body: '{"productIds":["a b/c"]}' });
    });

    it('never send a probe with a name left unfilled', () => {
        expect(probeWithGiven(probe(), {})).toBeUndefined();
    });
});
