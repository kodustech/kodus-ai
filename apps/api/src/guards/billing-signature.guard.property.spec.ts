import {
    InternalServerErrorException,
    UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as fc from 'fast-check';

import { billingSignatureHeaders } from '@libs/common/utils/billing-signature';

import { billingSignatureHeader as webSigner } from '../../../web/src/features/ee/subscription/_services/billing/signature';
import {
    BILLING_SIGNATURE_MAX_SKEW_MS,
    BillingSignatureGuard,
} from './billing-signature.guard';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({ log: jest.fn(), error: jest.fn(), warn: jest.fn() }),
}));

const NOW = 1_789_000_000_000;
const RUNS = { numRuns: 200 };

const guardWith = (secret: string | undefined) =>
    new BillingSignatureGuard({
        get: () => secret,
    } as unknown as ConfigService);

const run = (secret: string | undefined, req: object) =>
    guardWith(secret).canActivate({
        switchToHttp: () => ({ getRequest: () => req }),
    } as never);

const outcome = (secret: string | undefined, req: object): unknown => {
    try {
        return run(secret, req);
    } catch (error) {
        return error;
    }
};

const rejected = (result: unknown) => result instanceof UnauthorizedException;

const secretArb = fc
    .string({ minLength: 1, maxLength: 40 })
    .filter((s) => s === s.trim());
const methodArb = fc.constantFrom('GET', 'POST', 'PUT', 'PATCH', 'DELETE');
const pathArb = fc
    .array(fc.stringMatching(/^[a-z0-9-]{1,8}$/), {
        minLength: 1,
        maxLength: 4,
    })
    .map((parts) => `credits/${parts.join('/')}`);
const queryArb = fc.array(
    fc.tuple(
        fc.stringMatching(/^[a-zA-Z]{1,6}$/),
        fc.string({ maxLength: 12 }),
    ),
    { maxLength: 4 },
);
const bodyArb = fc.string({ maxLength: 60 });

type Pairs = Array<[string, string]>;

const toQuery = (pairs: Pairs) => new URLSearchParams(pairs).toString();
const sortedQuery = (pairs: Pairs) => {
    const params = new URLSearchParams(pairs);
    params.sort();
    return params.toString();
};

type Built = {
    method: string;
    url: string;
    body: string;
    headers: Record<string, string>;
};

/** A request exactly as the API receives it from the web signer. */
const fromWeb = (
    secret: string,
    method: string,
    path: string,
    pairs: Pairs,
    body: string,
    now = NOW,
): Built => {
    const query = toQuery(pairs);
    const relative = query ? `${path}?${query}` : path;
    const previous = process.env.API_BILLING_WEBHOOK_SECRET;
    const previousToken = process.env.API_CREDITS_SERVICE_TOKEN;
    process.env.API_BILLING_WEBHOOK_SECRET = secret;
    delete process.env.API_CREDITS_SERVICE_TOKEN;
    try {
        return {
            method,
            url: `/api/billing/${relative}`,
            body,
            headers: webSigner(method, relative, body, now),
        };
    } finally {
        if (previous === undefined)
            delete process.env.API_BILLING_WEBHOOK_SECRET;
        else process.env.API_BILLING_WEBHOOK_SECRET = previous;
        if (previousToken !== undefined)
            process.env.API_CREDITS_SERVICE_TOKEN = previousToken;
    }
};

const fromBackend = (
    secret: string,
    method: string,
    path: string,
    pairs: Pairs,
    body: string,
    now = NOW,
): Built => {
    const query = toQuery(pairs);
    const full = `/api/billing/${path}`;
    return {
        method,
        url: query ? `${full}?${query}` : full,
        body,
        headers: billingSignatureHeaders({
            secret,
            method,
            path: full,
            query,
            rawBody: body,
            now,
        }),
    };
};

const asRequest = (built: Built, overrides: Record<string, unknown> = {}) => ({
    method: built.method,
    originalUrl: built.url,
    body: {},
    rawBody: Buffer.from(built.body),
    headers: built.headers,
    ...overrides,
});

describe('BillingSignatureGuard (properties)', () => {
    beforeEach(() => {
        jest.spyOn(Date, 'now').mockReturnValue(NOW);
    });
    afterEach(() => {
        jest.restoreAllMocks();
    });

    const signers = [
        ['the API signer', fromBackend],
        ['the web signer', fromWeb],
    ] as const;

    describe.each(signers)('with %s', (_name, sign) => {
        it('accepts a request signed for its own method, path, query, time and body', async () => {
            await fc.assert(
                fc.property(
                    secretArb,
                    methodArb,
                    pathArb,
                    queryArb,
                    bodyArb,
                    (secret, method, path, pairs, body) => {
                        const built = sign(secret, method, path, pairs, body);
                        expect(run(secret, asRequest(built))).toBe(true);
                    },
                ),
                RUNS,
            );
        });

        it('accepts the same query with its parameters in another order', async () => {
            await fc.assert(
                fc.property(
                    secretArb,
                    pathArb,
                    queryArb,
                    (secret, path, pairs) => {
                        fc.pre(
                            new Set(pairs.map(([k]) => k)).size ===
                                pairs.length,
                        );
                        const built = sign(secret, 'GET', path, pairs, '');
                        const query = toQuery([...pairs].reverse());
                        const url = `/api/billing/${path}${query ? `?${query}` : ''}`;
                        expect(run(secret, asRequest({ ...built, url }))).toBe(
                            true,
                        );
                    },
                ),
                RUNS,
            );
        });

        it('rejects a request whose body differs from the signed one', async () => {
            await fc.assert(
                fc.property(
                    secretArb,
                    methodArb,
                    pathArb,
                    queryArb,
                    bodyArb,
                    bodyArb,
                    (secret, method, path, pairs, body, other) => {
                        fc.pre(
                            Buffer.from(body).toString() !==
                                Buffer.from(other).toString(),
                        );
                        const built = sign(secret, method, path, pairs, body);
                        const result = outcome(
                            secret,
                            asRequest(built, { rawBody: Buffer.from(other) }),
                        );
                        expect(rejected(result)).toBe(true);
                    },
                ),
                RUNS,
            );
        });

        it('rejects a signature for another method', async () => {
            await fc.assert(
                fc.property(
                    secretArb,
                    methodArb,
                    methodArb,
                    pathArb,
                    (secret, method, other, path) => {
                        fc.pre(method !== other);
                        const built = sign(secret, method, path, [], '');
                        expect(
                            rejected(
                                outcome(
                                    secret,
                                    asRequest(built, { method: other }),
                                ),
                            ),
                        ).toBe(true);
                    },
                ),
                RUNS,
            );
        });

        it('rejects a signature for another path', async () => {
            await fc.assert(
                fc.property(
                    secretArb,
                    pathArb,
                    pathArb,
                    (secret, path, other) => {
                        fc.pre(path !== other);
                        const built = sign(secret, 'GET', path, [], '');
                        expect(
                            rejected(
                                outcome(
                                    secret,
                                    asRequest(built, {
                                        originalUrl: `/api/billing/${other}`,
                                    }),
                                ),
                            ),
                        ).toBe(true);
                    },
                ),
                RUNS,
            );
        });

        it('rejects a signature for another query', async () => {
            await fc.assert(
                fc.property(
                    secretArb,
                    pathArb,
                    queryArb,
                    queryArb,
                    (secret, path, a, b) => {
                        fc.pre(sortedQuery(a) !== sortedQuery(b));
                        const built = sign(secret, 'GET', path, a, '');
                        const query = toQuery(b);
                        const url = `/api/billing/${path}${query ? `?${query}` : ''}`;
                        expect(
                            rejected(
                                outcome(secret, asRequest({ ...built, url })),
                            ),
                        ).toBe(true);
                    },
                ),
                RUNS,
            );
        });

        it('rejects a signature made with another secret', async () => {
            await fc.assert(
                fc.property(
                    secretArb,
                    secretArb,
                    pathArb,
                    (secret, other, path) => {
                        fc.pre(secret !== other);
                        const built = sign(other, 'GET', path, [], '');
                        expect(
                            rejected(outcome(secret, asRequest(built))),
                        ).toBe(true);
                    },
                ),
                RUNS,
            );
        });

        it('rejects a signature with any one character changed', async () => {
            await fc.assert(
                fc.property(
                    secretArb,
                    pathArb,
                    fc.nat(63),
                    fc.nat(14),
                    (secret, path, index, shift) => {
                        const built = sign(secret, 'GET', path, [], '');
                        const signature = built.headers['x-kodus-signature'];
                        const digits = '0123456789abcdef';
                        const current = digits.indexOf(signature[index]);
                        const replaced =
                            signature.slice(0, index) +
                            digits[(current + 1 + shift) % 16] +
                            signature.slice(index + 1);
                        const headers = {
                            ...built.headers,
                            'x-kodus-signature': replaced,
                        };
                        expect(
                            rejected(
                                outcome(secret, asRequest(built, { headers })),
                            ),
                        ).toBe(true);
                    },
                ),
                RUNS,
            );
        });

        it('rejects a signature that is truncated or extended', async () => {
            await fc.assert(
                fc.property(
                    secretArb,
                    pathArb,
                    fc.nat(63),
                    fc.string({ minLength: 1, maxLength: 8 }),
                    (secret, path, cut, extra) => {
                        const built = sign(secret, 'GET', path, [], '');
                        const signature = built.headers['x-kodus-signature'];
                        for (const changed of [
                            signature.slice(0, cut),
                            signature + extra,
                        ]) {
                            const headers = {
                                ...built.headers,
                                'x-kodus-signature': changed,
                            };
                            expect(
                                rejected(
                                    outcome(
                                        secret,
                                        asRequest(built, { headers }),
                                    ),
                                ),
                            ).toBe(true);
                        }
                    },
                ),
                RUNS,
            );
        });

        it('rejects a timestamp other than the signed one even inside the window', async () => {
            await fc.assert(
                fc.property(
                    secretArb,
                    pathArb,
                    fc
                        .integer({ min: -60_000, max: 60_000 })
                        .filter((n) => n !== 0),
                    (secret, path, delta) => {
                        const built = sign(secret, 'GET', path, [], '');
                        const headers = {
                            ...built.headers,
                            'x-kodus-timestamp': String(NOW + delta),
                        };
                        expect(
                            rejected(
                                outcome(secret, asRequest(built, { headers })),
                            ),
                        ).toBe(true);
                    },
                ),
                RUNS,
            );
        });

        it('honours the skew window at its exact boundaries', async () => {
            const edges = [
                [-BILLING_SIGNATURE_MAX_SKEW_MS, true],
                [BILLING_SIGNATURE_MAX_SKEW_MS, true],
                [-BILLING_SIGNATURE_MAX_SKEW_MS - 1, false],
                [BILLING_SIGNATURE_MAX_SKEW_MS + 1, false],
            ] as const;
            await fc.assert(
                fc.property(
                    secretArb,
                    pathArb,
                    fc.constantFrom(...edges),
                    (secret, path, [offset, accepted]) => {
                        const built = sign(
                            secret,
                            'GET',
                            path,
                            [],
                            '',
                            NOW + offset,
                        );
                        const result = outcome(secret, asRequest(built));
                        if (accepted) expect(result).toBe(true);
                        else expect(rejected(result)).toBe(true);
                    },
                ),
                { numRuns: 40 },
            );
        });
    });

    it('answers 401 and nothing else for arbitrary signature and timestamp headers', async () => {
        await fc.assert(
            fc.property(
                secretArb,
                fc.oneof(fc.string(), fc.string({ unit: 'binary' })),
                fc.oneof(
                    fc.string(),
                    fc.constantFrom(
                        '',
                        ' ',
                        'NaN',
                        'Infinity',
                        '0x10',
                        '1e3',
                        '-1',
                    ),
                ),
                (secret, signature, timestamp) => {
                    const result = outcome(secret, {
                        method: 'POST',
                        originalUrl: '/api/billing/credits/x',
                        body: {},
                        rawBody: Buffer.from('{}'),
                        headers: {
                            'x-kodus-signature': signature,
                            'x-kodus-timestamp': timestamp,
                        },
                    });
                    expect(rejected(result)).toBe(true);
                },
            ),
            { numRuns: 500 },
        );
    });

    it('answers 401 when the signature header is absent', async () => {
        await fc.assert(
            fc.property(secretArb, pathArb, (secret, path) => {
                const built = fromBackend(secret, 'GET', path, [], '');
                const headers = { ...built.headers };
                delete headers['x-kodus-signature'];
                expect(
                    rejected(outcome(secret, asRequest(built, { headers }))),
                ).toBe(true);
            }),
            RUNS,
        );
    });

    it('answers 500 for every request when no secret is configured', async () => {
        await fc.assert(
            fc.property(
                fc.constantFrom(undefined, ''),
                pathArb,
                (secret, path) => {
                    const built = fromBackend('x', 'GET', path, [], '');
                    expect(outcome(secret, asRequest(built))).toBeInstanceOf(
                        InternalServerErrorException,
                    );
                },
            ),
            { numRuns: 20 },
        );
    });

    it('accepts a web signature when the shared secret has surrounding whitespace', async () => {
        await fc.assert(
            fc.property(
                fc.constantFrom('s3cret\n', ' s3cret', 's3cret '),
                (secret) => {
                    const built = fromWeb(secret, 'GET', 'credits/a', [], '');
                    expect(run(secret, asRequest(built))).toBe(true);
                },
            ),
            { numRuns: 10 },
        );
    });

    it('rejects a body whose bytes differ from the signed ones even when they decode to the same text', () => {
        // The signed text holds U+FFFD; the wire carries a byte that is not
        // valid UTF-8 and decodes to that same character.
        const built = fromBackend('s', 'POST', 'credits/a', [], '\uFFFD');
        const result = outcome(
            's',
            asRequest(built, { rawBody: Buffer.from([0xff]) }),
        );
        expect(rejected(result)).toBe(true);
    });
});
