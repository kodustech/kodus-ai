import { get_encoding } from 'tiktoken';

import {
    estimateTextTokens,
    MAX_ENCODED_TAIL_SAMPLE_CHARS,
    MAX_ENCODED_TEXT_CHARS,
} from './token-estimate';

/**
 * Real tokenizer. The context compressor counts every message each step on
 * the worker's main thread. A single 157 MB tool message of ordinary text,
 * with no long run for the run guard to catch, held the event loop 85s in
 * prod (2026-12-08): tiktoken is linear there, about 2 MB/s.
 */
jest.retryTimes(2, { logErrorsBeforeRetry: true });

describe('estimateTextTokens — text longer than the encoder may read', () => {
    const enc = get_encoding('o200k_base');
    const exact = (t: string) => enc.encode_ordinary(t).length;
    const fresh = (t: string, worstCase = false) =>
        estimateTextTokens(t, { cache: false, worstCase });

    const LINE =
        'export function total(a: number, b: number) { return a + b; }\n';
    const huge = (chars: number) =>
        LINE.repeat(Math.ceil(chars / LINE.length)).slice(0, chars);

    // A wall-clock bound: the only thing a duration can be held to.
    it('answers fast on 40M characters of ordinary text', () => {
        const text = huge(40_000_000);
        const started = Date.now();
        fresh(text);
        expect(Date.now() - started).toBeLessThan(2_000);
    });

    it('answers fast at the worst case too, the mode the compressor uses', () => {
        const text = huge(40_000_000);
        const started = Date.now();
        fresh(text, true);
        expect(Date.now() - started).toBeLessThan(2_000);
    });

    it('encodes the head, and scales a sample of the rest', () => {
        const text = huge(MAX_ENCODED_TEXT_CHARS * 3);
        const rest = text.slice(MAX_ENCODED_TEXT_CHARS);
        const sample = rest.slice(0, MAX_ENCODED_TAIL_SAMPLE_CHARS);
        expect(fresh(text)).toBe(
            exact(text.slice(0, MAX_ENCODED_TEXT_CHARS)) +
                Math.ceil((exact(sample) * rest.length) / sample.length),
        );
    });

    it('counts the rest at one token a UTF-8 byte at the worst case', () => {
        const text = huge(MAX_ENCODED_TEXT_CHARS * 2);
        const head = text.slice(0, MAX_ENCODED_TEXT_CHARS);
        const rest = text.slice(MAX_ENCODED_TEXT_CHARS);
        expect(fresh(text, true)).toBe(
            exact(head) + Buffer.byteLength(rest, 'utf8'),
        );
    });

    it('does not read a base64 tail at the ratio of prose', () => {
        const base64 = Buffer.from(
            Array.from({ length: 1_500_000 }, (_, i) => (i * 7919) % 251),
        ).toString('base64');
        const text = `${huge(MAX_ENCODED_TEXT_CHARS)}${base64}`;
        const counted = fresh(text);
        const real = exact(text);
        // A flat 3 characters a token would read this tail at half its size.
        expect(Math.abs(counted - real) / real).toBeLessThan(0.1);
    });

    it('counts a text at the limit exactly, as before', () => {
        const text = huge(MAX_ENCODED_TEXT_CHARS);
        expect(fresh(text)).toBe(exact(text));
    });

    it('cuts before a surrogate pair rather than through it', () => {
        const prefix = 'ab '
            .repeat(MAX_ENCODED_TEXT_CHARS)
            .slice(0, MAX_ENCODED_TEXT_CHARS - 1);
        const text = `${prefix}😀 tail`;
        expect(text.charCodeAt(MAX_ENCODED_TEXT_CHARS - 1)).toBe(0xd83d);
        expect(fresh(text)).toBe(exact(prefix) + exact('😀 tail'));
    });
});
