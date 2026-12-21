/**
 * Shared token estimator — the SINGLE tiktoken-backed home (Phase 5, plan 05-02).
 *
 * `estimateTextTokens` used to live in
 * `libs/agent-harness/infrastructure/compression/token-estimator.ts`. It was
 * lifted here so BOTH callers — the agent-harness compression path AND the new
 * BYOK tpm (tokens-per-minute) reservoir gate in libs/llm — share ONE tokenizer
 * (Don't-Hand-Roll). The agent-harness module now re-exports these symbols, so
 * every existing caller resolves unchanged. There is no second tokenizer.
 *
 * We count with tiktoken's `o200k_base` encoding (the GPT-4o family vocabulary).
 * It is NOT the exact tokenizer of every BYOK model, but it is a far tighter
 * bound than chars/4 across the code + JSON we send, and being model-agnostic
 * keeps this util free of per-provider coupling. `encode_ordinary` is used so
 * special-token-like sequences in diffs (e.g. `<|endoftext|>`) count as plain
 * text instead of throwing. On any failure (WASM load, encode throw) we fall
 * back to a conservative chars/token ratio so token counting never crashes.
 *
 * Why libs/llm and not libs/agent-harness: the tpm gate is enforced in
 * `byok-model-wrapper.ts` (libs/llm) and libs/llm must NOT depend on
 * libs/agent-harness. libs/agent-harness already depends on libs/llm elsewhere,
 * so re-exporting from agent-harness → libs/llm keeps the dependency arrow
 * one-directional (no import cycle).
 */
import { createHash } from 'crypto';

import { get_encoding, type Tiktoken } from 'tiktoken';

/**
 * Fallback ratio for when the tokenizer cannot load. DELIBERATELY conservative,
 * which is not what this comment used to claim.
 *
 * It said "dense code is closer to ~3 chars/token than 4". Measured against
 * `get_encoding('o200k_base')` on this repo's own TypeScript, that is false —
 * dense code runs about 4.2 chars/token, so the flat-4 estimates this constant
 * was written to correct land within ~5% while 3 OVER-counts by 28-40%.
 *
 * The value stays at 3 anyway, because a fallback guards a decision (does this
 * prompt fit?) where over-counting costs a needless split and under-counting
 * costs a failed run. What changes is the justification: this is a safety
 * margin, not an accurate ratio, and nobody should "correct" another estimator
 * to 3 on the strength of the old sentence.
 */
export const FALLBACK_CHARS_PER_TOKEN = 3;

/**
 * The fallback for a caller whose limit is a hard one (a request that must
 * fit the model's window): one token per ASCII character. Dense text runs far
 * below 3 characters per token in o200k_base — measured 1.14 for SVG path
 * data, 1.45 for base64, 1.75 for hex — so the ordinary fallback can let
 * such a text through at less than half its real size.
 */
export const WORST_CASE_CHARS_PER_TOKEN = 1;

/**
 * The worst case for one non-ASCII UTF-16 code unit: a byte-level BPE never
 * spends more than a token per UTF-8 byte, and a code unit is at most three
 * bytes (a surrogate pair is four bytes over two units). o200k spends 1.5 per
 * unit on 🫠 and 2 on 𠮷 and U+2000.
 */
const WORST_CASE_TOKENS_PER_NON_ASCII_UNIT = 3;

/** Tokens a text can never exceed: what `worstCase` counts uncounted text at. */
function worstCaseTokens(length: number, nonAscii: number): number {
    return (
        Math.ceil((length - nonAscii) / WORST_CASE_CHARS_PER_TOKEN) +
        nonAscii * WORST_CASE_TOKENS_PER_NON_ASCII_UNIT
    );
}

let encoder: Tiktoken | null = null;
let encoderFailed = false;

function getEncoder(): Tiktoken | null {
    if (encoder) {
        return encoder;
    }
    if (encoderFailed) {
        return null;
    }
    try {
        encoder = get_encoding('o200k_base');
        return encoder;
    } catch {
        // WASM unavailable / load failure — never retry, use the char fallback.
        encoderFailed = true;
        return null;
    }
}

/**
 * Memo for repeated measurements of the SAME text.
 *
 * Tokenizing is not free: ~15ms for a 92k-char file. The review planner walks
 * the same diffs several times — estimate, then chunk, then re-estimate per
 * chunk, then recurse — and an agent loop re-measures every message of its
 * conversation on each step (the context compressor, and the BYOK wrapper's
 * admission). Without this, a step costs the whole conversation again.
 *
 * Keyed by a digest of the text above MEMO_DIGEST_MIN_CHARS, so an entry holds
 * ~44 chars, never the text: that is what lets it hold MEMO_MAX_ENTRIES. At 512
 * entries keyed by the text itself, 50 concurrent deep scans (4 lenses, ~25
 * messages each) evicted each other's messages on every step, and tokenizing
 * took two thirds of the process's CPU (2026-12-21, evals/security-scan/load.js).
 * SHA-256 runs ~1GB/s natively; tiktoken ~2MB/s. Nothing above
 * MEMO_MAX_CHARS is cached here: the few huge texts that repeat go to the large
 * memo below. Insertion order eviction — the access pattern is a sweep, not a
 * hot subset, so LRU bookkeeping would cost more than it saves.
 */
const MEMO_MAX_ENTRIES = 16_384;
export const MEMO_MAX_CHARS = 200_000;
/** Shorter texts are their own key: digesting them costs what it saves. */
const MEMO_DIGEST_MIN_CHARS = 256;
const memo = new Map<string, number>();

function memoKey(text: string): string {
    return text.length < MEMO_DIGEST_MIN_CHARS
        ? text
        : '#' + createHash('sha256').update(text).digest('base64');
}

/**
 * Memo for the few HUGE texts that do repeat: the head message of an agent
 * run (diff plus graph context), which the context compressor re-measures
 * on every step and several more times when it trims rounds.
 *
 * Kept out of the main memo, it was tokenized in full on every count. On
 * 2026-11-23 a 2,353,179-char graph context cost 1.8s per count and held a
 * worker's event loop 9.2s in one compression pass (seen as a 9.4s "slow
 * query" whose reply waited on the loop). This memo makes every count after
 * the first a lookup.
 *
 * Bounded by entries and by total characters, so a long-running worker
 * holds at most LARGE_MEMO_MAX_TOTAL_CHARS (~16MB of UTF-16) here; the
 * least recently used text goes first, since one run reuses one head.
 * A text above LARGE_MEMO_MAX_TOTAL_CHARS on its own is never cached.
 */
const LARGE_MEMO_MAX_ENTRIES = 8;
const LARGE_MEMO_MAX_TOTAL_CHARS = 8_000_000;
const largeMemo = new Map<string, number>();
let largeMemoChars = 0;

function rememberLarge(text: string, tokens: number): number {
    if (text.length > LARGE_MEMO_MAX_TOTAL_CHARS) {
        return tokens;
    }
    while (
        largeMemo.size > 0 &&
        (largeMemo.size >= LARGE_MEMO_MAX_ENTRIES ||
            largeMemoChars + text.length > LARGE_MEMO_MAX_TOTAL_CHARS)
    ) {
        const oldest = largeMemo.keys().next().value as string;
        largeMemo.delete(oldest);
        largeMemoChars -= oldest.length;
    }
    largeMemo.set(text, tokens);
    largeMemoChars += text.length;
    return tokens;
}

function recallLarge(text: string): number | undefined {
    const hit = largeMemo.get(text);
    if (hit !== undefined) {
        // Re-insert: Map order is the LRU order.
        largeMemo.delete(text);
        largeMemo.set(text, hit);
    }
    return hit;
}

/** @internal Exported for testing purposes only */
export function _resetTokenEstimateMemo(): void {
    memo.clear();
    largeMemo.clear();
    largeMemoChars = 0;
}

function remember(text: string, key: string, tokens: number): number {
    if (text.length > MEMO_MAX_CHARS) {
        return rememberLarge(text, tokens);
    }
    if (memo.size >= MEMO_MAX_ENTRIES) {
        const oldest = memo.keys().next().value;
        if (oldest !== undefined) {
            memo.delete(oldest);
        }
    }
    memo.set(key, tokens);
    return tokens;
}

/**
 * Longest run without whitespace that tiktoken is asked to encode.
 *
 * tiktoken's BPE is quadratic in the length of one pre-token piece, and a
 * piece never spans whitespace. A long run with no separator (a repeated
 * character, a hex blob, a minified line pasted by a grep) took 0.9s at 40KB
 * locally and froze a worker for 88s in prod (2026-11-19, inside the context
 * compressor). Longer runs are counted with the conservative char ratio
 * instead: a code token is never this long, so ordinary text is counted
 * exactly as before.
 */
export const MAX_ENCODED_RUN_CHARS = 1_000;

/**
 * Most characters of one text tiktoken is asked to encode. Linear in the
 * text, not quadratic, but the count runs on the worker's main thread:
 * ordinary text goes through at about 2 MB/s, so one 157 MB tool message held
 * the event loop 85s inside the context compressor (2026-12-08, the run guard
 * above cannot see it: no long run). The head is encoded; the rest is
 * counted at the worst case, or estimated from a sample of it; no prompt this
 * long is sent whole anyway.
 */
export const MAX_ENCODED_TEXT_CHARS = 500_000;

/** Characters of the text past MAX_ENCODED_TEXT_CHARS an estimate encodes. */
export const MAX_ENCODED_TAIL_SAMPLE_CHARS = 100_000;

function isWhitespace(code: number): boolean {
    // Unicode White_Space, the set tiktoken's `\s` splits on: a character
    // missing here would restart a whitespace run at every step, so a run
    // alternating it with a space would never reach the limit while
    // tiktoken still saw one quadratic piece.
    return (
        (code >= 9 && code <= 13) ||
        code === 32 ||
        code === 0x85 ||
        code === 0xa0 ||
        code === 0x1680 ||
        (code >= 0x2000 && code <= 0x200a) ||
        code === 0x2028 ||
        code === 0x2029 ||
        code === 0x202f ||
        code === 0x205f ||
        code === 0x3000
    );
}

/** What tiktoken's pre-tokenizer keeps in one piece, as far as cost goes. */
const enum Stretch {
    Whitespace,
    /** Letters and anything else outside ASCII: one piece can span them. */
    Letters,
    /** o200k cuts digits into pieces of three: never one long piece. */
    Digits,
    /** ASCII punctuation and symbols: a run of them is one piece. */
    Symbols,
}

function stretchOf(code: number): Stretch {
    if (isWhitespace(code)) return Stretch.Whitespace;
    if (code >= 48 && code <= 57) return Stretch.Digits;
    if (
        (code >= 65 && code <= 90) ||
        (code >= 97 && code <= 122) ||
        code > 0x7f
    ) {
        return Stretch.Letters;
    }
    return Stretch.Symbols;
}

/**
 * tiktoken count, except that a stretch of more than MAX_ENCODED_RUN_CHARS
 * characters that tiktoken keeps in one pre-token piece (whitespace, letters,
 * or symbols) is estimated instead: its BPE is quadratic in a piece's length,
 * and a piece never spans two of these. Measured at 40k chars: a letter run
 * 0.64s, a repeated `=` 0.98s; base64, hex, minified JSON and digit runs,
 * whose pieces are short, 4-9ms. So those are counted exactly. They used to
 * be estimated as one whitespace-free run, at ~4 characters a token, which
 * read a 0.5MB base64 image at half its size (#2233) and a tool's JSON
 * result, which has no spaces, the same way.
 *
 * A whitespace stretch counts by the fallback ratio (conservative: tiktoken
 * packs many spaces per token). In a letter or symbol stretch, ASCII
 * characters count by the fallback ratio and every other character as one
 * token (CJK and other scripts written without spaces run about 1-1.5
 * characters per token, so 3 would under-count them). One linear pass over
 * the text; no regex (a `\S{n,}` scan would itself be O(n·k)).
 */
function countTokens(enc: Tiktoken, text: string, worstCase = false): number {
    if (text.length <= MAX_ENCODED_RUN_CHARS) {
        return enc.encode_ordinary(text).length;
    }
    if (text.length > MAX_ENCODED_TEXT_CHARS) {
        // Not in the middle of a surrogate pair.
        const high = text.charCodeAt(MAX_ENCODED_TEXT_CHARS - 1);
        const cut =
            high >= 0xd800 && high <= 0xdbff
                ? MAX_ENCODED_TEXT_CHARS - 1
                : MAX_ENCODED_TEXT_CHARS;
        const rest = text.slice(cut);
        const head = countTokens(enc, text.slice(0, cut), worstCase);
        // A byte-level BPE spends at most a token per UTF-8 byte: a limit
        // counts the rest at that.
        if (worstCase) return head + Buffer.byteLength(rest, 'utf8');
        // An estimate counts a sample of the rest and scales it: the text may
        // be prose (about 4 characters a token) or base64 (about 1.5), and
        // one ratio for both would miss either by half.
        const sample = rest.slice(0, MAX_ENCODED_TAIL_SAMPLE_CHARS);
        return (
            head +
            Math.ceil(
                (countTokens(enc, sample, false) * rest.length) / sample.length,
            )
        );
    }
    let tokens = 0;
    let segmentStart = 0;
    let runStart = 0;
    let runKind = stretchOf(text.charCodeAt(0));
    let longRuns = false;
    // Non-ASCII code units in the current stretch.
    let runNonAscii = 0;
    const flushRun = (runEnd: number) => {
        const length = runEnd - runStart;
        // A long digit run is encoded (o200k cuts it in threes, never one
        // long piece), except for a limit: some tokenizers spend a token per
        // digit, and the worst case is held to that.
        if (
            length <= MAX_ENCODED_RUN_CHARS ||
            (runKind === Stretch.Digits && !worstCase)
        ) {
            return;
        }
        longRuns = true;
        if (runStart > segmentStart) {
            tokens += enc.encode_ordinary(
                text.slice(segmentStart, runStart),
            ).length;
        }
        tokens += worstCase
            ? worstCaseTokens(length, runNonAscii)
            : runKind === Stretch.Whitespace
              ? Math.ceil(length / FALLBACK_CHARS_PER_TOKEN)
              : Math.ceil((length - runNonAscii) / FALLBACK_CHARS_PER_TOKEN) +
                runNonAscii;
        segmentStart = runEnd;
    };
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        const kind = stretchOf(code);
        if (kind !== runKind) {
            flushRun(i);
            runStart = i;
            runKind = kind;
            runNonAscii = 0;
        }
        if (code > 0x7f) runNonAscii++;
    }
    flushRun(text.length);
    if (!longRuns) return enc.encode_ordinary(text).length;
    if (segmentStart < text.length) {
        tokens += enc.encode_ordinary(text.slice(segmentStart)).length;
    }
    return tokens;
}

/** Token count of a single string; transient slices can bypass the shared memo. */
export function estimateTextTokens(
    text: string,
    options?: {
        cache?: boolean;
        /**
         * Count what the tokenizer can't (it failed to load, or a run too
         * long to encode) at its worst: a token per ASCII character, three
         * per other code unit, a long digit run included (some tokenizers
         * spend a token per digit). For a limit the text must never
         * exceed. Not memoized, so a cached ordinary count never answers it.
         */
        worstCase?: boolean;
    },
): number {
    // A non-string (an object with a huge `length` from parsed input) is not
    // text, and must not set the bound of the character loop.
    if (typeof text !== 'string' || !text) {
        return 0;
    }
    const worstCase = options?.worstCase === true;
    const useMemo = options?.cache !== false && !options?.worstCase;
    let hit: number | undefined;
    // The large memo keys by the text itself; only the main one digests.
    const key = useMemo && text.length <= MEMO_MAX_CHARS ? memoKey(text) : '';
    if (useMemo) {
        hit = text.length > MEMO_MAX_CHARS ? recallLarge(text) : memo.get(key);
    }
    if (hit !== undefined) {
        return hit;
    }
    const enc = getEncoder();
    if (enc) {
        try {
            const tokens = countTokens(enc, text, worstCase);
            return useMemo ? remember(text, key, tokens) : tokens;
        } catch {
            // fall through to the char estimate
        }
    }
    // A byte-level BPE spends at most a token per UTF-8 byte.
    return worstCase
        ? Buffer.byteLength(text, 'utf8')
        : Math.ceil(text.length / FALLBACK_CHARS_PER_TOKEN);
}
