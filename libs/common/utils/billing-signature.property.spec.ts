import { createHmac } from 'crypto';

import * as fc from 'fast-check';

import {
    BILLING_SIGNATURE_HEADER,
    BILLING_TIMESTAMP_HEADER,
    billingSignatureHeaders,
    billingSignaturePayload,
    canonicalBillingQuery,
} from './billing-signature';

const RUNS = { numRuns: 200 };
const pairs = fc.array(
    fc.tuple(
        fc.stringMatching(/^[a-zA-Z]{1,6}$/),
        fc.string({ maxLength: 12 }),
    ),
    { maxLength: 5 },
);
const secretArb = fc
    .string({ minLength: 1, maxLength: 40 })
    .filter((s) => s.trim() !== '');
const methodArb = fc.constantFrom('get', 'GET', 'Post', 'POST', 'delete');

describe('billing signature (properties)', () => {
    it('produces the same canonical query for any ordering of distinct parameter names', async () => {
        await fc.assert(
            fc.property(pairs, fc.integer(), (entries, seed) => {
                fc.pre(
                    new Set(entries.map(([k]) => k)).size === entries.length,
                );
                const shuffled = [...entries].sort(
                    (a, b) =>
                        ((a[0].length * 31 + seed) % 7) -
                        ((b[0].length * 31 + seed) % 7),
                );
                expect(
                    canonicalBillingQuery(
                        new URLSearchParams(shuffled).toString(),
                    ),
                ).toBe(
                    canonicalBillingQuery(
                        new URLSearchParams(entries).toString(),
                    ),
                );
            }),
            RUNS,
        );
    });

    it('reads a leading question mark and the plain string form as the same query', async () => {
        await fc.assert(
            fc.property(pairs, (entries) => {
                const qs = new URLSearchParams(entries).toString();
                expect(canonicalBillingQuery(`?${qs}`)).toBe(
                    canonicalBillingQuery(qs),
                );
            }),
            RUNS,
        );
    });

    it('does not throw for any string query', async () => {
        await fc.assert(
            fc.property(fc.string({ unit: 'binary' }), (q) => {
                expect(typeof canonicalBillingQuery(q)).toBe('string');
            }),
            RUNS,
        );
    });

    it('signs exactly the HMAC-SHA256 of the payload with the supplied time', async () => {
        await fc.assert(
            fc.property(
                secretArb,
                methodArb,
                fc.string({ maxLength: 20 }),
                pairs,
                fc.string({ maxLength: 40 }),
                fc.integer({ min: 0, max: 2 ** 41 }),
                (secret, method, path, entries, rawBody, now) => {
                    const query = new URLSearchParams(entries).toString();
                    const headers = billingSignatureHeaders({
                        secret,
                        method,
                        path,
                        query,
                        rawBody,
                        now,
                    });
                    expect(headers[BILLING_TIMESTAMP_HEADER]).toBe(String(now));
                    expect(headers[BILLING_SIGNATURE_HEADER]).toBe(
                        createHmac('sha256', secret.trim())
                            .update(
                                billingSignaturePayload({
                                    method,
                                    path,
                                    query,
                                    timestamp: String(now),
                                    rawBody,
                                }),
                            )
                            .digest('hex'),
                    );
                },
            ),
            RUNS,
        );
    });

    it('gives different signatures for different bodies, secrets, timestamps or methods', async () => {
        await fc.assert(
            fc.property(
                secretArb,
                secretArb,
                fc.string({ maxLength: 30 }),
                fc.string({ maxLength: 30 }),
                fc.integer({ min: 0, max: 1000 }),
                fc.integer({ min: 0, max: 1000 }),
                (s1, s2, b1, b2, t1, t2) => {
                    const sig = (
                        secret: string,
                        method: string,
                        rawBody: string,
                        now: number,
                    ) =>
                        billingSignatureHeaders({
                            secret,
                            method,
                            path: '/api/billing/credits/x',
                            rawBody,
                            now,
                        })[BILLING_SIGNATURE_HEADER];
                    const base = sig(s1, 'POST', b1, t1);
                    if (s1.trim() !== s2.trim())
                        expect(sig(s2, 'POST', b1, t1)).not.toBe(base);
                    if (b1 !== b2)
                        expect(sig(s1, 'POST', b2, t1)).not.toBe(base);
                    if (t1 !== t2)
                        expect(sig(s1, 'POST', b1, t2)).not.toBe(base);
                    expect(sig(s1, 'PUT', b1, t1)).not.toBe(base);
                },
            ),
            RUNS,
        );
    });

    it('ignores letter case of the method and anything after a question mark in the path', async () => {
        await fc.assert(
            fc.property(
                secretArb,
                fc.string({ maxLength: 20 }),
                (secret, tail) => {
                    const a = billingSignatureHeaders({
                        secret,
                        method: 'get',
                        path: '/p',
                        now: 1,
                    });
                    const b = billingSignatureHeaders({
                        secret,
                        method: 'GET',
                        path: `/p?${tail}`,
                        now: 1,
                    });
                    expect(a).toEqual(b);
                },
            ),
            RUNS,
        );
    });

    it('signs with the secret trimmed, as the billing service reads it, and sends nothing for a blank one', async () => {
        await fc.assert(
            fc.property(
                secretArb,
                fc.constantFrom('', ' ', '\n', ' \t\n'),
                fc.constantFrom('', ' ', '\n'),
                (secret, left, right) => {
                    const args = { method: 'GET', path: '/p', now: 5 };
                    expect(
                        billingSignatureHeaders({
                            ...args,
                            secret: `${left}${secret}${right}`,
                        }),
                    ).toEqual(billingSignatureHeaders({ ...args, secret }));
                    expect(
                        billingSignatureHeaders({
                            ...args,
                            secret: `${left}${right}`,
                        }),
                    ).toEqual({});
                },
            ),
            RUNS,
        );
    });

    it('sends no headers when the secret is empty', async () => {
        await fc.assert(
            fc.property(methodArb, fc.string(), (method, path) => {
                expect(
                    billingSignatureHeaders({ secret: '', method, path }),
                ).toEqual({});
            }),
            RUNS,
        );
    });

    it('treats an absent body as the empty body', async () => {
        await fc.assert(
            fc.property(secretArb, (secret) => {
                const base = { secret, method: 'GET', path: '/p', now: 5 };
                expect(billingSignatureHeaders(base)).toEqual(
                    billingSignatureHeaders({ ...base, rawBody: '' }),
                );
            }),
            RUNS,
        );
    });
});
