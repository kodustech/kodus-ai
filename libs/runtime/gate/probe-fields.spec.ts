import type { Probe, ProbeResult } from '@libs/runtime/probe/probe.schema';

import { normalizeFields } from './probe-fields';

// The fields of a JSON body: every value the response carries is compared,
// however deep, and an empty object is a value too.

const probe = { id: 'p', origin: 'agent', purpose: 'p', expected: '200', compare: ['status'], spec: { kind: 'http', target: { service: 'app', port: 3000 }, method: 'GET', path: '/' } } as Probe;
const fieldsOf = (body: unknown) =>
    normalizeFields(probe, { stepId: '00000000-0000-4000-8000-000000000001', executor: 'observer', imageId: 'i', transport: 'ok', http: { status: 200, headers: {}, body: JSON.stringify(body) } } as ProbeResult);
const deep = (leaf: unknown, levels: number): unknown => (levels === 0 ? leaf : { a: deep(leaf, levels - 1) });

describe('normalizeFields on a JSON body', () => {
    it.each([9, 12, 30])('a value %i levels deep that changes gives different fields', (levels) => {
        expect(fieldsOf(deep(1, levels))).not.toEqual(fieldsOf(deep(2, levels)));
    });

    it('a value at the depth cap is compared as its whole subtree', () => {
        const fields = fieldsOf(deep({ x: 1 }, 9));
        expect(Object.values(fields)).toContain(JSON.stringify(deep({ x: 1 }, 0)));
    });

    it('an empty object is a value: {} and a missing key differ, and {} and {"k":1} differ', () => {
        expect(fieldsOf({ data: {} })).not.toEqual(fieldsOf({}));
        expect(fieldsOf({})).toEqual({ status: '200', json: '{}' });
        expect(fieldsOf({ data: {} })).not.toEqual(fieldsOf({ data: { k: 1 } }));
    });

    it('a shallow object keeps one field per value', () => {
        expect(fieldsOf({ id: 7, user: { name: 'ana' } })).toEqual({ status: '200', 'json.id': '7', 'json.user.name': '"ana"' });
    });
});

describe('normalizeFields on the requests a page made', () => {
    const page = { ...probe, compare: ['network'], spec: { kind: 'browser', steps: [{ goto: '/' }], viewport: { width: 800, height: 600 } } } as Probe;
    const network = (...calls: Array<[string, string]>) =>
        normalizeFields(page, {
            stepId: '00000000-0000-4000-8000-000000000001', executor: 'observer', imageId: 'i', transport: 'ok',
            browser: { steps: [], console: [], network: calls.map(([method, url], at) => ({ method, url, status: 200, at, ms: 1 })), truncated: false },
        } as unknown as ProbeResult).network;

    it('a poll that repeats and the order of the requests are no difference', () => {
        expect(network(['GET', '/a'], ['GET', '/poll'], ['GET', '/poll'])).toBe(network(['GET', '/poll'], ['GET', '/a']));
        expect(network(['OPTIONS', '/a'], ['HEAD', '/b'], ['OPTIONS', '/a'])).toBe(network(['HEAD', '/b'], ['OPTIONS', '/a']));
    });

    it('a write sent twice is two writes', () => {
        expect(network(['POST', '/api/orders'], ['POST', '/api/orders'])).not.toBe(network(['POST', '/api/orders']));
        expect(network(['POST', '/a'], ['PUT', '/b'])).toBe(network(['PUT', '/b'], ['POST', '/a']));
    });
});

describe('normalizeFields on a body the cell cut', () => {
    const cut = (body: string, whole: string, headers: Record<string, string> = {}) =>
        normalizeFields(probe, {
            stepId: '00000000-0000-4000-8000-000000000001', executor: 'observer', imageId: 'i', transport: 'ok',
            http: { status: 200, headers: { ...headers, 'x-kodus-observer-body-truncated': '90000', 'x-kodus-observer-body-sha256': whole }, body },
        } as ProbeResult);

    it('keeps the digest of the whole answer, so a change past the cut is seen', () => {
        const [a, b] = [cut('{"tools":[1,', 'aaa'), cut('{"tools":[1,', 'bbb')];
        const kept = { status: '200', json: 'not_json', 'body.sha256': '2adbcf9d241b33aec8c0053873b692b7f88567b6ffdf33547429be044df819c7' };
        expect(a).toEqual({ ...kept, 'body.cut.sha256': 'aaa' });
        expect(b).toEqual({ ...kept, 'body.cut.sha256': 'bbb' });
    });

    it('an HTML page is still compared by its text and tags alone', () => {
        expect(cut('<!doctype html><p>hi</p>', 'aaa', { 'content-type': 'text/html' })).not.toHaveProperty(['body.cut.sha256']);
    });
});
