import {
    BLOCKED_CUSTOM_HEADERS,
    CustomHeaderValidationError,
    isCustomHeaderTargetUrl,
    MAX_CUSTOM_HEADERS,
    MAX_CUSTOM_HEADERS_BYTES,
    MAX_HEADER_NAME_LENGTH,
    MAX_HEADER_VALUE_LENGTH,
    mergeCustomHeaders,
    parseEnvCustomHeaders,
    resolveCustomHeaders,
    validateCustomHeaders,
} from './custom-headers';

describe('custom-headers', () => {
    const originalCryptoKey = process.env.API_CRYPTO_KEY;

    afterEach(() => {
        if (originalCryptoKey === undefined) {
            delete process.env.API_CRYPTO_KEY;
        } else {
            process.env.API_CRYPTO_KEY = originalCryptoKey;
        }
    });

    describe('validateCustomHeaders', () => {
        it('returns empty object for undefined or null', () => {
            expect(validateCustomHeaders(undefined)).toEqual({});
            expect(validateCustomHeaders(null)).toEqual({});
        });

        it('accepts valid RFC 7230 headers and trims values while preserving name casing', () => {
            expect(
                validateCustomHeaders({
                    'CommandCode-Session-Id': '  {{session_id}}  ',
                    'X-Tenant-ID': 'acme-corp',
                    "X-Valid!#$%&'*+-.^_`|~": 'ok',
                }),
            ).toEqual({
                'CommandCode-Session-Id': '{{session_id}}',
                'X-Tenant-ID': 'acme-corp',
                "X-Valid!#$%&'*+-.^_`|~": 'ok',
            });
        });

        it('rejects non-plain objects', () => {
            expect(() => validateCustomHeaders([])).toThrow(
                CustomHeaderValidationError,
            );
            expect(() => validateCustomHeaders('foo')).toThrow(
                CustomHeaderValidationError,
            );
            expect(() => validateCustomHeaders(123)).toThrow(
                CustomHeaderValidationError,
            );
        });

        it('rejects invalid RFC 7230 header names and overly long names without echoing untrusted names', () => {
            expect(() =>
                validateCustomHeaders({ 'Bad Header': 'secret-val' }),
            ).toThrow(
                expect.objectContaining({
                    message: expect.stringMatching(/Custom header #1.*RFC 7230/),
                }),
            );
            expect(() =>
                validateCustomHeaders({ 'Bad Header': 'secret-val' }),
            ).toThrow(
                expect.objectContaining({
                    message: expect.not.stringContaining('Bad Header'),
                }),
            );
            expect(() =>
                validateCustomHeaders({ 'Bad:Header': 'secret-val' }),
            ).toThrow(
                expect.objectContaining({
                    message: expect.not.stringContaining('Bad:Header'),
                }),
            );
            expect(() => validateCustomHeaders({ '': 'secret-val' })).toThrow(
                CustomHeaderValidationError,
            );
            expect(() =>
                validateCustomHeaders({
                    ['X'.repeat(MAX_HEADER_NAME_LENGTH + 1)]: 'ok',
                }),
            ).toThrow(CustomHeaderValidationError);
        });

        it('rejects CRLF, NUL, control chars, and non-printable ASCII without echoing names or values', () => {
            const name = 'X-Sensitive-Header';
            const secret = 'super-secret-value';
            const assertSafeControlError = (value: string) => {
                let thrown: unknown;
                try {
                    validateCustomHeaders({ [name]: value });
                } catch (err) {
                    thrown = err;
                }
                expect(thrown).toBeInstanceOf(CustomHeaderValidationError);
                const msg = (thrown as Error).message;
                expect(msg).not.toContain(name);
                expect(msg).not.toContain(secret);
                return msg;
            };

            expect(assertSafeControlError(`${secret}\r\nInjected: 1`)).toBe(
                'Custom header #1 contains forbidden control characters.',
            );
            expect(assertSafeControlError(`${secret}\n`)).toBe(
                'Custom header #1 contains forbidden control characters.',
            );
            expect(assertSafeControlError(`${secret}\x00`)).toBe(
                'Custom header #1 contains forbidden control characters.',
            );
            expect(assertSafeControlError(`${secret}\x7f`)).toBe(
                'Custom header #1 contains forbidden control characters.',
            );
            expect(assertSafeControlError(`${secret}™`)).toBe(
                'Custom header #1 contains non-printable ASCII characters.',
            );
        });

        it('rejects empty values and values exceeding max length without echoing names', () => {
            const assertExactError = (
                input: Record<string, string>,
                expected: string,
            ) => {
                let thrown: unknown;
                try {
                    validateCustomHeaders(input);
                } catch (err) {
                    thrown = err;
                }
                expect(thrown).toBeInstanceOf(CustomHeaderValidationError);
                expect((thrown as Error).message).toBe(expected);
            };

            assertExactError(
                { 'X-Empty': '   ' },
                'Custom header #1 cannot be empty.',
            );
            assertExactError(
                { 'X-Long': 'a'.repeat(MAX_HEADER_VALUE_LENGTH + 1) },
                `Custom header #1 exceeds maximum value length of ${MAX_HEADER_VALUE_LENGTH} characters.`,
            );
        });

        it('rejects non-string header values without echoing names', () => {
            let thrown: unknown;
            try {
                validateCustomHeaders({ 'X-Num': 42 as unknown as string });
            } catch (err) {
                thrown = err;
            }
            expect(thrown).toBeInstanceOf(CustomHeaderValidationError);
            expect((thrown as Error).message).toBe(
                'Custom header #1 must have a string value.',
            );
        });

        it('rejects case-insensitive duplicate header names without echoing them', () => {
            let thrown: unknown;
            try {
                validateCustomHeaders({
                    'X-Tenant': 'one',
                    'x-tenant': 'two',
                });
            } catch (err) {
                thrown = err;
            }
            expect(thrown).toBeInstanceOf(CustomHeaderValidationError);
            expect((thrown as Error).message).toBe(
                'Custom header #2 duplicates custom header #1 (case-insensitive).',
            );
        });

        it('blocks all reserved, hop-by-hop, auth, and SDK-owned headers case-insensitively without echoing name or value', () => {
            for (const blocked of BLOCKED_CUSTOM_HEADERS) {
                const mixed = blocked.toUpperCase();
                let thrown: unknown;
                try {
                    validateCustomHeaders({ [mixed]: 'should-not-echo' });
                } catch (err) {
                    thrown = err;
                }
                expect(thrown).toBeInstanceOf(CustomHeaderValidationError);
                const msg = (thrown as Error).message;
                expect(msg).toBe(
                    'Custom header #1 uses a reserved or SDK-owned header name and cannot be overridden.',
                );
                expect(msg).not.toContain(mixed);
                expect(msg).not.toContain('should-not-echo');
            }
        });

        it('enforces max header count and max combined byte size', () => {
            const tooMany: Record<string, string> = {};
            for (let i = 0; i < MAX_CUSTOM_HEADERS + 1; i++) {
                tooMany[`X-H-${i}`] = 'ok';
            }
            expect(() => validateCustomHeaders(tooMany)).toThrow(
                new RegExp(String(MAX_CUSTOM_HEADERS)),
            );

            const tooLarge: Record<string, string> = {};
            for (let i = 0; i < 5; i++) {
                tooLarge[`X-Big-${i}`] = 'v'.repeat(900);
            }
            expect(() => validateCustomHeaders(tooLarge)).toThrow(
                new RegExp(String(MAX_CUSTOM_HEADERS_BYTES)),
            );
        });
    });

    describe('resolveCustomHeaders', () => {
        it('expands {{session_id}} deterministically using byokModelId, credentialId, or HMAC fallback', () => {
            const r1 = resolveCustomHeaders(
                { 'CommandCode-Session-Id': 'sess-{{session_id}}' },
                {
                    model: 'm1',
                    byokModelId: 'model-id-1',
                    credentialId: 'cred-1',
                },
            );
            const r2 = resolveCustomHeaders(
                { 'CommandCode-Session-Id': 'sess-{{session_id}}' },
                {
                    model: 'm2',
                    byokModelId: 'model-id-1',
                    credentialId: 'cred-2',
                },
            );
            expect(r1?.['CommandCode-Session-Id']).toMatch(
                /^sess-[0-9a-f]{32}$/,
            );
            expect(r1).toEqual(r2);

            const byCred = resolveCustomHeaders(
                { 'CommandCode-Session-Id': '{{session_id}}' },
                { model: 'm1', credentialId: 'cred-only' },
            );
            expect(byCred?.['CommandCode-Session-Id']).toMatch(/^[0-9a-f]{32}$/);
            expect(byCred?.['CommandCode-Session-Id']).not.toBe(
                r1?.['CommandCode-Session-Id']?.replace('sess-', ''),
            );

            process.env.API_CRYPTO_KEY = 'a'.repeat(64);
            const hmac1 = resolveCustomHeaders(
                { 'CommandCode-Session-Id': '{{session_id}}' },
                { model: 'gpt-x', baseURL: 'https://gw.example.com/v1' },
            );
            const hmac2 = resolveCustomHeaders(
                { 'CommandCode-Session-Id': '{{session_id}}' },
                { model: 'gpt-x', baseURL: 'https://gw.example.com/v1' },
            );
            expect(hmac1?.['CommandCode-Session-Id']).toMatch(/^[0-9a-f]{32}$/);
            expect(hmac1).toEqual(hmac2);
        });

        it('throws when {{session_id}} falls back to HMAC and API_CRYPTO_KEY is missing', () => {
            delete process.env.API_CRYPTO_KEY;
            expect(() =>
                resolveCustomHeaders(
                    { 'CommandCode-Session-Id': '{{session_id}}' },
                    { model: 'gpt-x', baseURL: 'https://gw.example.com/v1' },
                ),
            ).toThrow(/API_CRYPTO_KEY/);
        });

        it('does not require API_CRYPTO_KEY when no header uses {{session_id}}', () => {
            delete process.env.API_CRYPTO_KEY;
            expect(
                resolveCustomHeaders(
                    { 'X-Tenant': 'acme' },
                    { model: 'gpt-x', baseURL: 'https://gw.example.com/v1' },
                ),
            ).toEqual({ 'X-Tenant': 'acme' });
        });
    });

    describe('mergeCustomHeaders', () => {
        it('merges defaults and custom headers with case-insensitive user precedence', () => {
            expect(
                mergeCustomHeaders(
                    { 'x-opencode-session': 'auto-id', 'X-Default': '1' },
                    { 'X-OpenCode-Session': 'user-id', 'X-Custom': '2' },
                ),
            ).toEqual({
                'X-Default': '1',
                'X-OpenCode-Session': 'user-id',
                'X-Custom': '2',
            });
        });

        it('returns undefined when both inputs are empty', () => {
            expect(mergeCustomHeaders(undefined, undefined)).toBeUndefined();
            expect(mergeCustomHeaders({}, {})).toBeUndefined();
        });
    });

    describe('isCustomHeaderTargetUrl', () => {
        it('rejects unset, malformed, and default provider hosts', () => {
            expect(isCustomHeaderTargetUrl('openai', undefined)).toBe(false);
            expect(
                isCustomHeaderTargetUrl('openai', 'https://api.openai.com/v1'),
            ).toBe(false);
            expect(
                isCustomHeaderTargetUrl('openai', 'https://API.OPENAI.COM/v1'),
            ).toBe(false);
            expect(
                isCustomHeaderTargetUrl(
                    'openai',
                    'https://gateway.example.com/v1',
                ),
            ).toBe(true);

            expect(isCustomHeaderTargetUrl('anthropic', undefined)).toBe(false);
            expect(
                isCustomHeaderTargetUrl(
                    'anthropic',
                    'https://api.anthropic.com',
                ),
            ).toBe(false);
            expect(
                isCustomHeaderTargetUrl(
                    'anthropic',
                    'https://gateway.example.com',
                ),
            ).toBe(true);
        });
    });

    describe('parseEnvCustomHeaders', () => {
        it('returns undefined when unset or blank', () => {
            expect(parseEnvCustomHeaders(undefined)).toBeUndefined();
            expect(parseEnvCustomHeaders('   ')).toBeUndefined();
        });

        it('parses valid JSON object of custom headers', () => {
            expect(
                parseEnvCustomHeaders(
                    '{"CommandCode-Session-Id":"{{session_id}}","X-Env":"prod"}',
                ),
            ).toEqual({
                'CommandCode-Session-Id': '{{session_id}}',
                'X-Env': 'prod',
            });
        });

        it('fails closed with CONFIG_INVALID on malformed JSON, arrays, non-strings, or blocked headers', () => {
            for (const bad of [
                '{not-json',
                '["a","b"]',
                '{"X-Num":123}',
                '{"Authorization":"Bearer secret-do-not-echo"}',
                '{"X-Bad":"line1\\r\\nline2"}',
            ]) {
                try {
                    parseEnvCustomHeaders(bad);
                    fail(`Expected parseEnvCustomHeaders(${bad}) to throw`);
                } catch (err) {
                    expect(err).toBeInstanceOf(CustomHeaderValidationError);
                    expect((err as CustomHeaderValidationError).code).toBe(
                        'CONFIG_INVALID',
                    );
                    expect((err as Error).message).not.toContain(
                        'secret-do-not-echo',
                    );
                }
            }
        });
    });
});
