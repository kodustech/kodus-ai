import type { Probe } from '@libs/runtime/probe';

import { type Given, givenProbeOf, probeWithGiven } from './probe-given';

// The cell writes a held value wherever the request it is sent reads {{name}}: only the places the plan wrote may read so.

const HELD = { token: 'aa1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a01' };
const JSON_TYPE = { 'Content-Type': 'application/json' };
const probe = (spec: Record<string, unknown>): Probe =>
    ({ id: 'p', purpose: 'x', expected: '200', compare: ['status'], spec: { kind: 'http', target: { service: 'api', port: 80 }, method: 'POST', path: '/items', timeoutMs: 1_000, ...spec } }) as never;

describe('a captured value that reads as a placeholder', () => {
    it.each([
        ['a body', { headers: JSON_TYPE, body: '{"title":"{{id}}"}' }, '{{token}}'],
        ['a header', { headers: { 'X-Item': '{{id}}' } }, '{{token}}'],
        ['a request that sends the held value elsewhere', { headers: { ...JSON_TYPE, Authorization: 'Bearer {{token}}' }, body: '{"title":"{{id}}"}' }, 'a {{token}} b'],
        ['a header that sends the held value too', { headers: { 'X-Item': '{{id}} {{token}}' } }, '{{token}}'],
        ['a path the plan wrote braces in', { path: '/items/{{{{id}}}}' }, 'token'],
        ['braces the plan wrote around it', { headers: { 'X-Item': '{{{id}}}' } }, '{token}'],
    ])('is never sent in %s', (_where, spec, id) => {
        expect(probeWithGiven(probe(spec), { id }, HELD)).toBeUndefined();
        const given = [{ method: 'POST', path: '/items', ...spec }] as Given;
        expect(givenProbeOf(probe({}), given, 0, { id }, HELD)).toBeUndefined();
    });

    it('is encoded in a path, and any other text goes as it is', () => {
        expect(probeWithGiven(probe({ path: '/items/{{id}}' }), { id: '{{token}}' }, HELD)?.spec).toMatchObject({ path: '/items/%7B%7Btoken%7D%7D' });
        expect(probeWithGiven(probe({ headers: { 'X-Item': '{{id}} {{token}}' } }), { id: '{{other}} {x}' }, HELD)?.spec).toMatchObject({ headers: { 'X-Item': '{{other}} {x} {{token}}' } });
    });
});

describe('a name every object inherits', () => {
    const probe = { id: 'p', purpose: 'x', expected: '200', compare: ['status'], spec: { kind: 'http', target: { service: 'api', port: 80 }, method: 'GET', path: '/items', timeoutMs: 1_000 } } as never;

    it('is encoded in a path like any other captured value', () => {
        const sent = givenProbeOf(probe, [{ method: 'GET', path: '/items/{{constructor}}' }], 0, { constructor: 'a/b?c' } as never);
        expect((sent as any)?.spec.path).toBe('/items/a%2Fb%3Fc');
    });

    it('has no value when nothing captured it', () => {
        expect(givenProbeOf(probe, [{ method: 'GET', path: '/items/{{constructor}}' }], 0, {})).toBeUndefined();
    });
});
