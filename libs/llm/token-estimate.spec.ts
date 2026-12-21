/**
 * Mutation-killing spec for estimateTextTokens.
 *
 * `tiktoken` is fully mocked so the tests are deterministic (no WASM) and can
 * drive every branch of the estimator:
 *   - the `!text` guard (returns 0 before the encoder is ever consulted),
 *   - the encoder success path (exact encode_ordinary length, 'o200k_base'),
 *   - the encoder-load-failure fallback (get_encoding throws, never retries),
 *   - the encode-throw fallback (encoder present but encode_ordinary throws),
 *   - the Math.ceil(len / FALLBACK_CHARS_PER_TOKEN) arithmetic + boundaries.
 *
 * The module keeps encoder state in module-level singletons (`encoder`,
 * `encoderFailed`), so each scenario is run inside jest.isolateModules to get a
 * fresh module (and a fresh tiktoken mock) with clean caching state.
 */

jest.mock('tiktoken', () => ({
    get_encoding: jest.fn(),
    // `type Tiktoken` is a type-only import; nothing to mock for it at runtime.
}));

/**
 * Run `body` against a freshly-required token-estimate module. `configure`
 * receives the fresh tiktoken.get_encoding jest.fn so the test can set its
 * behavior BEFORE estimateTextTokens is called (getEncoder is lazy).
 */
function withFreshModule(configure, body) {
    jest.isolateModules(() => {
        const tiktoken = require('tiktoken');
        configure(tiktoken.get_encoding);
        const mod = require('./token-estimate');
        body(mod, tiktoken.get_encoding);
    });
}

/** Encoder stub whose encode_ordinary always returns an array of `len`. */
function fixedLengthEncoder(len, spy?) {
    return {
        encode_ordinary: (text) => {
            if (spy) {
                spy(text);
            }
            return new Array(len);
        },
    };
}

beforeEach(() => {
    jest.clearAllMocks();
});

describe('estimateTextTokens — falsy guard', () => {
    it('returns 0 for empty string even when the encoder would return non-zero', () => {
        withFreshModule(
            (getEncoding) => {
                // Encoder would report 5 tokens for ANY input; the guard must win.
                getEncoding.mockReturnValue(fixedLengthEncoder(5));
            },
            ({ estimateTextTokens }, getEncoding) => {
                expect(estimateTextTokens('')).toBe(0);
                // Guard short-circuits before the encoder is ever consulted.
                expect(getEncoding).not.toHaveBeenCalled();
            },
        );
    });

    it('returns 0 for null and undefined', () => {
        withFreshModule(
            (getEncoding) => {
                getEncoding.mockReturnValue(fixedLengthEncoder(5));
            },
            ({ estimateTextTokens }) => {
                expect(estimateTextTokens(null)).toBe(0);
                expect(estimateTextTokens(undefined)).toBe(0);
            },
        );
    });

    it('returns 0 for a non-string with a length, without reading it', () => {
        withFreshModule(
            (getEncoding) => {
                getEncoding.mockReturnValue(fixedLengthEncoder(5));
            },
            ({ estimateTextTokens }, getEncoding) => {
                expect(
                    estimateTextTokens({ length: 1e9 } as unknown as string),
                ).toBe(0);
                expect(getEncoding).not.toHaveBeenCalled();
            },
        );
    });

    it('does NOT short-circuit a non-empty string (guard is !text, not always-true)', () => {
        withFreshModule(
            (getEncoding) => {
                getEncoding.mockReturnValue(fixedLengthEncoder(5));
            },
            ({ estimateTextTokens }) => {
                // A single non-empty char must reach the encoder → 5, not 0.
                expect(estimateTextTokens('x')).toBe(5);
            },
        );
    });
});

describe('estimateTextTokens — encoder success path', () => {
    it('can bypass the prompt memo without reading or replacing cached estimates', () => {
        const encode = jest
            .fn()
            .mockReturnValueOnce([1])
            .mockReturnValueOnce([1, 2])
            .mockReturnValueOnce([1, 2, 3])
            .mockReturnValueOnce([1, 2, 3, 4]);
        withFreshModule(
            (getEncoding) =>
                getEncoding.mockReturnValue({ encode_ordinary: encode }),
            ({ estimateTextTokens }) => {
                expect(estimateTextTokens('stored')).toBe(1);
                expect(estimateTextTokens('stored', { cache: false })).toBe(2);
                expect(estimateTextTokens('stored')).toBe(1);
                expect(estimateTextTokens('transient', { cache: false })).toBe(
                    3,
                );
                expect(estimateTextTokens('transient')).toBe(4);
                expect(encode).toHaveBeenCalledTimes(4);
            },
        );
    });

    it('returns the EXACT encode_ordinary length, not the char fallback', () => {
        const encodeSpy = jest.fn();
        withFreshModule(
            (getEncoding) => {
                getEncoding.mockReturnValue(fixedLengthEncoder(11, encodeSpy));
            },
            ({ estimateTextTokens }) => {
                // 'abcdef' has length 6 → fallback would be ceil(6/3)=2. Encoder wins → 11.
                expect(estimateTextTokens('abcdef')).toBe(11);
                expect(encodeSpy).toHaveBeenCalledWith('abcdef');
            },
        );
    });

    it('requests the o200k_base encoding specifically', () => {
        withFreshModule(
            (getEncoding) => {
                getEncoding.mockReturnValue(fixedLengthEncoder(3));
            },
            ({ estimateTextTokens }, getEncoding) => {
                estimateTextTokens('hello');
                expect(getEncoding).toHaveBeenCalledWith('o200k_base');
            },
        );
    });

    it('caches the encoder — get_encoding is called once across many estimates', () => {
        withFreshModule(
            (getEncoding) => {
                getEncoding.mockReturnValue(fixedLengthEncoder(4));
            },
            ({ estimateTextTokens }, getEncoding) => {
                expect(estimateTextTokens('one')).toBe(4);
                expect(estimateTextTokens('two')).toBe(4);
                expect(estimateTextTokens('three')).toBe(4);
                expect(getEncoding).toHaveBeenCalledTimes(1);
            },
        );
    });
});

describe('estimateTextTokens — fallback when encoder cannot load', () => {
    it('falls back to ceil(len / 3) when get_encoding throws', () => {
        withFreshModule(
            (getEncoding) => {
                getEncoding.mockImplementation(() => {
                    throw new Error('WASM unavailable');
                });
            },
            ({ estimateTextTokens }) => {
                // length 7 → ceil(7/3) = 3.
                expect(estimateTextTokens('abcdefg')).toBe(3);
            },
        );
    });

    it('never retries get_encoding after a load failure (encoderFailed latch)', () => {
        withFreshModule(
            (getEncoding) => {
                getEncoding.mockImplementation(() => {
                    throw new Error('WASM unavailable');
                });
            },
            ({ estimateTextTokens }, getEncoding) => {
                expect(estimateTextTokens('abcdefg')).toBe(3);
                expect(estimateTextTokens('abcdefg')).toBe(3);
                expect(estimateTextTokens('abcdefg')).toBe(3);
                // Latched failure: get_encoding is attempted exactly once, not per call.
                expect(getEncoding).toHaveBeenCalledTimes(1);
            },
        );
    });
});

describe('estimateTextTokens — fallback when encode_ordinary throws', () => {
    it('falls through to the char estimate when the encoder throws mid-encode', () => {
        withFreshModule(
            (getEncoding) => {
                getEncoding.mockReturnValue({
                    encode_ordinary: () => {
                        throw new Error('encode boom');
                    },
                });
            },
            ({ estimateTextTokens }) => {
                // length 10 → ceil(10/3) = 4.
                expect(estimateTextTokens('abcdefghij')).toBe(4);
            },
        );
    });
});

describe('estimateTextTokens — fallback arithmetic (Math.ceil, divisor 3)', () => {
    // All of these force the fallback path via a throwing get_encoding, then
    // pin the exact ceil(len / 3) result to kill divisor and rounding mutants.
    const cases = [
        { text: 'abc', len: 3, expected: 1 }, // 3/3 = 1 exact; /2 would give 2
        { text: 'abcd', len: 4, expected: 2 }, // 4/3 = 1.33 → ceil 2 (floor/round or /4 would be 1)
    ];

    for (const { text, len, expected } of cases) {
        it(`ceil(${len}/3) === ${expected}`, () => {
            expect(text.length).toBe(len); // sanity: input length is what we think
            withFreshModule(
                (getEncoding) => {
                    getEncoding.mockImplementation(() => {
                        throw new Error('no wasm');
                    });
                },
                ({ estimateTextTokens }) => {
                    expect(estimateTextTokens(text)).toBe(expected);
                },
            );
        });
    }
});

describe('estimateTextTokens — large-text memo (2026-11-23 9.2s compressor stall)', () => {
    /** A text above the 200k-char main memo bound, with no long runs. */
    const huge = (n: number, tag: string) =>
        `${tag} ${'ab '.repeat(Math.ceil(n / 3))}`.slice(0, n);

    it('tokenizes a repeated 2.35M-char head once', () => {
        const encode = jest.fn().mockReturnValue([1, 2, 3]);
        withFreshModule(
            (getEncoding) =>
                getEncoding.mockReturnValue({ encode_ordinary: encode }),
            ({
                estimateTextTokens,
                MAX_ENCODED_TEXT_CHARS,
                MAX_ENCODED_TAIL_SAMPLE_CHARS,
            }) => {
                const head = huge(2_353_179, 'head');
                // The encoder reads the head and a sample of the rest (3
                // tokens each here); the rest is scaled from the sample.
                const counted =
                    3 +
                    Math.ceil(
                        (3 * (head.length - MAX_ENCODED_TEXT_CHARS)) /
                            MAX_ENCODED_TAIL_SAMPLE_CHARS,
                    );
                expect(estimateTextTokens(head)).toBe(counted);
                // A fresh string with the same content (JSON.stringify of
                // the same message on the next step) is a hit too.
                expect(estimateTextTokens(head.slice(0))).toBe(counted);
                expect(estimateTextTokens(`${head}`)).toBe(counted);
                // The head and the sample of the rest: once, not per call.
                expect(encode).toHaveBeenCalledTimes(2);
            },
        );
    });

    it('still honours cache: false for huge texts', () => {
        const encode = jest.fn().mockReturnValue([1]);
        withFreshModule(
            (getEncoding) =>
                getEncoding.mockReturnValue({ encode_ordinary: encode }),
            ({ estimateTextTokens }) => {
                const text = huge(300_000, 'transient');
                estimateTextTokens(text, { cache: false });
                estimateTextTokens(text, { cache: false });
                expect(encode).toHaveBeenCalledTimes(2);
                // The bypassed calls did not write the memo either.
                estimateTextTokens(text);
                expect(encode).toHaveBeenCalledTimes(3);
            },
        );
    });

    it('is bounded by total characters, evicting the least recently used', () => {
        const encode = jest.fn().mockReturnValue([1]);
        withFreshModule(
            (getEncoding) =>
                getEncoding.mockReturnValue({ encode_ordinary: encode }),
            ({ estimateTextTokens }) => {
                const a = huge(3_000_000, 'a');
                const b = huge(3_000_000, 'b');
                const c = huge(3_000_000, 'c');
                estimateTextTokens(a);
                estimateTextTokens(b);
                estimateTextTokens(a); // a is now the most recent
                estimateTextTokens(c); // 9M > 8M: evicts b, not a
                expect(encode).toHaveBeenCalledTimes(6);

                estimateTextTokens(a);
                expect(encode).toHaveBeenCalledTimes(6);
                estimateTextTokens(b);
                expect(encode).toHaveBeenCalledTimes(8);
            },
        );
    });

    it('never caches a text larger than the whole budget', () => {
        const encode = jest.fn().mockReturnValue([1]);
        withFreshModule(
            (getEncoding) =>
                getEncoding.mockReturnValue({ encode_ordinary: encode }),
            ({ estimateTextTokens }) => {
                const giant = huge(8_000_001, 'giant');
                estimateTextTokens(giant);
                estimateTextTokens(giant);
                expect(encode).toHaveBeenCalledTimes(4);
            },
        );
    });
});

describe('estimateTextTokens — memo bounds', () => {
    it('holds at most 8 large texts, evicting the oldest', () => {
        const encode = jest.fn().mockReturnValue([1]);
        withFreshModule(
            (getEncoding) =>
                getEncoding.mockReturnValue({ encode_ordinary: encode }),
            ({ estimateTextTokens }) => {
                // 9 × 200,001 chars is far under the 8M-char budget, so only
                // the entry cap can evict the first one.
                const texts = Array.from({ length: 9 }, (_, i) =>
                    `${i} ${'ab '.repeat(66_667)}`.slice(0, 200_001),
                );
                texts.forEach((t) => estimateTextTokens(t));
                expect(encode).toHaveBeenCalledTimes(9);
                estimateTextTokens(texts[8]);
                expect(encode).toHaveBeenCalledTimes(9);
                estimateTextTokens(texts[0]);
                expect(encode).toHaveBeenCalledTimes(10);
            },
        );
    });

    it('keeps thousands of messages counted, so concurrent agent loops do not evict each other', () => {
        const encode = jest.fn().mockReturnValue([1]);
        withFreshModule(
            (getEncoding) =>
                getEncoding.mockReturnValue({ encode_ordinary: encode }),
            ({ estimateTextTokens }) => {
                // 5,000 distinct messages, short and digested ones: 50 scans
                // of 4 lenses of ~25 messages, re-measured on the next step.
                const texts = Array.from({ length: 5_000 }, (_, i) =>
                    i % 2 ? `msg ${i}` : `${i} ${'tool result '.repeat(40)}`,
                );
                texts.forEach((t) => estimateTextTokens(t));
                texts.forEach((t) => estimateTextTokens(t));
                expect(encode).toHaveBeenCalledTimes(5_000);
            },
        );
    });

    it('reads a text of exactly 200,000 chars from the memo it was written to', () => {
        const encode = jest.fn().mockReturnValue([1]);
        withFreshModule(
            (getEncoding) =>
                getEncoding.mockReturnValue({ encode_ordinary: encode }),
            ({ estimateTextTokens }) => {
                const text = 'ab '.repeat(66_667).slice(0, 200_000);
                estimateTextTokens(text);
                estimateTextTokens(text);
                expect(encode).toHaveBeenCalledTimes(1);
            },
        );
    });
});
