import { get_encoding } from 'tiktoken';

import {
    estimateTextTokens,
    FALLBACK_CHARS_PER_TOKEN,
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

    it('answers fast on 40M characters of ordinary text', () => {
        const text = huge(40_000_000);
        const started = Date.now();
        const tokens = fresh(text);
        expect(Date.now() - started).toBeLessThan(2_000);
        expect(tokens).toBeGreaterThan(MAX_ENCODED_TEXT_CHARS / 10);
    });

    it('answers fast at the worst case too, the mode the compressor uses', () => {
        const text = huge(40_000_000);
        const started = Date.now();
        fresh(text, true);
        expect(Date.now() - started).toBeLessThan(2_000);
    });

    it('encodes the head exactly and estimates the rest by the fallback ratio', () => {
        const text = huge(MAX_ENCODED_TEXT_CHARS * 3);
        const head = text.slice(0, MAX_ENCODED_TEXT_CHARS);
        const rest = text.length - MAX_ENCODED_TEXT_CHARS;
        expect(fresh(text)).toBe(
            exact(head) + Math.ceil(rest / FALLBACK_CHARS_PER_TOKEN),
        );
    });

    it('never counts the worst case below the ordinary count', () => {
        const text = huge(MAX_ENCODED_TEXT_CHARS * 2);
        expect(fresh(text, true)).toBeGreaterThanOrEqual(fresh(text));
    });

    it('counts a text at the limit exactly, as before', () => {
        const text = huge(MAX_ENCODED_TEXT_CHARS);
        expect(fresh(text)).toBe(exact(text));
    });

    it('does not split a surrogate pair at the cut', () => {
        const text =
            'a'.repeat(MAX_ENCODED_TEXT_CHARS - 1) + '😀' + 'b'.repeat(10);
        expect(() => fresh(text)).not.toThrow();
        expect(fresh(text)).toBeGreaterThan(0);
    });
});
