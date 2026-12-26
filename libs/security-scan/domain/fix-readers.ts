import type {
    ReaderCheck,
    ReaderKind,
    ReaderPlace,
} from '@libs/issues/domain/reader-check';
import { opensWithUseClient } from './cookie-checks';
import { credentialKind, maskCredentials } from './credential-shapes';
import { parseRgOutput } from './surface/collect-surface';

/**
 * The mechanical counterpart of the fix instruction in scan-prompts.ts
 * ("keep the callers and readers the finding names; never offer a smaller
 * option that would break one of them"): the prompt asks the model, this
 * reads the source. No model call, no execution, no diff: it looks up, by
 * literal, who else reads what the fix would change. A search finds what is
 * spelled out; a reader that builds the name at run time is not found, which
 * is why an empty list is "none found by literal search", never "safe".
 */
export const READER_CHECK_LIMITS = {
    maxReaders: 20,
    maxLiterals: 6,
    maxSymbols: 3,
    /** Lines of grep output read per search. */
    maxGrepLines: 500,
    minLiteral: 4,
    /** A cookie name is looked up by itself: `sid` is the common session cookie. */
    minCookieLiteral: 3,
    maxLiteral: 64,
};

export interface ReaderCheckDeps {
    grep: (
        pattern: string,
        path: string,
        glob?: string,
        options?: { securityScan?: boolean },
    ) => Promise<string>;
    read: (path: string, start: number, end: number) => Promise<string>;
    /** Tracked file -> blob sha at the scanned commit; empty when unknown. */
    blobs: ReadonlyMap<string, string>;
}

export interface ReaderCheckFinding {
    filePath: string;
    startLine: number;
    endLine: number;
    /** The fix prose the finding carries. */
    fix?: string;
}

type LiteralKind = 'cookie' | 'header' | 'env' | 'code';
interface Literal {
    value: string;
    kind: LiteralKind;
}

const IGNORED_LITERALS = new Set(
    [
        'strict',
        'lax',
        'none',
        'true',
        'false',
        'secure',
        'http',
        'https',
        'utf8',
        'utf-8',
        'base64',
        'production',
        'development',
        'test',
        'bearer',
        'content-type',
        'authorization',
        'accept',
        'host',
        'user-agent',
        'cookie',
        'set-cookie',
        'origin',
        'referer',
        'default',
        'object',
        'string',
        'number',
        'undefined',
        'function',
        'error',
    ].map((s) => s.toLowerCase()),
);

const SYMBOL_STOP = new Set([
    'true',
    'false',
    'null',
    'nil',
    'void',
    'this',
    'self',
    'string',
    'error',
    'func',
    'const',
    'type',
    'return',
    'async',
    'await',
    'bool',
    'int64',
    'uint',
    'byte',
    'bytes',
]);

/** `#` opens a comment except in Go, JavaScript and TypeScript, where it is code. */
const stripStrings = (line: string, hash: boolean) => {
    const code = line
        .replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""')
        .replace(/\/\/.*$/, '');
    return hash ? code.replace(/#.*$/, '') : code;
};

function depthShape(lines: string[], from: number, to: number, hash: boolean) {
    let depth = 0;
    let min = 0;
    for (let i = from; i <= to; i++) {
        for (const ch of stripStrings(lines[i - 1] ?? '', hash)) {
            if ('([{'.includes(ch)) depth++;
            else if (')]}'.includes(ch)) {
                depth--;
                if (depth < min) min = depth;
            }
        }
    }
    return { depth, min };
}

/**
 * The smallest run of lines holding the finding's lines whose brackets
 * balance: the call a cookie or header is set in. Bounded; the finding's own
 * lines when none balances.
 */
export function enclosingCall(
    lines: string[],
    start: number,
    end: number,
    hashComments = true,
): { from: number; to: number } {
    const hash = hashComments;
    const last = Math.min(end, lines.length);
    // A call that is open where the finding starts: its line opens the window.
    const open: { ch: string; line: number }[] = [];
    for (let i = Math.max(1, start - 15); i < start; i++) {
        for (const ch of stripStrings(lines[i - 1] ?? '', hash)) {
            if ('([{'.includes(ch)) open.push({ ch, line: i });
            else if (')]}'.includes(ch)) open.pop();
        }
    }
    const call = [...open].reverse().find((o) => o.ch === '(');
    const first = call ? call.line : start;
    for (let from = first; from <= start; from++) {
        for (let down = 0; down <= 25; down++) {
            const to = Math.min(lines.length, last + down);
            const { depth, min } = depthShape(lines, from, to, hash);
            if (depth === 0 && min >= 0) return { from, to };
        }
    }
    return { from: start, to: last };
}

/** A line that carries a signing secret or passphrase: no literal on it is kept. */
const SECRET_LINE =
    /secret|passphrase|passwd|password|signing|\bsalt\b|\bkeys?\s*[:=\[(]|cookie-?parser\s*\(|cookie-?session\s*\(/i;

const SHAPE = /^[A-Za-z][A-Za-z0-9_.:-]*[A-Za-z0-9]$/;

function kindOf(value: string, line: string): LiteralKind | undefined {
    if (/cookie/i.test(line)) return 'cookie';
    if (/getenv|environ|\benv\b|process\.env|os\.Getenv/i.test(line))
        return 'env';
    if (
        /header/i.test(line) ||
        /^x-[a-z0-9-]+$/i.test(value) ||
        /^[A-Z][a-z0-9]+(-[A-Z0-9][a-z0-9]*)+$/.test(value)
    )
        return 'header';
    if (/^[A-Z][A-Z0-9_]{3,}$/.test(value)) return 'code';
    return undefined;
}

/** What comes right before a cookie's name: res.cookie(, .set(, setCookie(c, , name: */
const COOKIE_NAME_SLOT =
    /(?:\.cookie\s*\(|\.(?:set|get)\s*\(|\b(?:set|get)Cookies?\s*\((?:\s*[\w$]+\s*,)?|\bname\s*:)\s*$/;

/**
 * String literals of length 4+ that name something other code can look up by
 * the same spelling: a cookie, a header, an environment variable, an error
 * code. A literal shaped like a credential is never kept.
 */
export function keyedLiterals(
    lines: string[],
    from: number,
    to: number,
): Literal[] {
    const out = new Map<string, Literal>();
    for (let i = from; i <= to; i++) {
        const line = lines[i - 1] ?? '';
        if (SECRET_LINE.test(line)) continue;
        const quoted = /(["'`])((?:\\.|(?!\1)[^\\\n])*)\1/g;
        let m: RegExpExecArray | null;
        while ((m = quoted.exec(line))) {
            const value = m[2];
            // Three letters only for the cookie's own name, never for an
            // option on its line ('low', 'dev').
            const min =
                kindOf(value, line) === 'cookie' &&
                COOKIE_NAME_SLOT.test(line.slice(0, m.index))
                    ? READER_CHECK_LIMITS.minCookieLiteral
                    : READER_CHECK_LIMITS.minLiteral;
            if (
                value.length < min ||
                value.length > READER_CHECK_LIMITS.maxLiteral ||
                !SHAPE.test(value) ||
                (m[1] === '`' && value.includes('${')) ||
                IGNORED_LITERALS.has(value.toLowerCase()) ||
                credentialKind(value) ||
                maskCredentials(value) !== value
            )
                continue;
            const kind = kindOf(value, line);
            if (kind && !out.has(value)) out.set(value, { value, kind });
        }
    }
    return [...out.values()].slice(0, READER_CHECK_LIMITS.maxLiterals);
}

type Lang = 'go' | 'ts';
const langOf = (file: string): Lang | undefined =>
    /\.go$/.test(file)
        ? 'go'
        : /\.(?:[cm]?[jt]sx?)$/.test(file)
          ? 'ts'
          : undefined;

/**
 * Unexported symbols the fix text names in backticks. Go: a lowercase name
 * stays inside its package directory. TypeScript: a name declared in the
 * file without `export` stays in the file. An exported name is never taken:
 * searched repository-wide it matches every unrelated use of the word.
 */
export function scopedSymbols(
    fix: string | undefined,
    lang: Lang | undefined,
    whole: string,
): string[] {
    if (!fix || !lang) return [];
    const out = new Set<string>();
    const ticks = /`([A-Za-z_][\w.]*)(?:\(\))?`/g;
    let m: RegExpExecArray | null;
    while ((m = ticks.exec(fix))) {
        const name = m[1].split('.').pop() ?? '';
        if (name.length < READER_CHECK_LIMITS.minLiteral) continue;
        if (SYMBOL_STOP.has(name.toLowerCase())) continue;
        if (!/^[a-z_]/.test(name)) continue;
        if (!new RegExp(`\\b${escapeRegex(name)}\\b`).test(whole)) continue;
        if (lang === 'ts') {
            const declared = new RegExp(
                `^(?!\\s*export\\b).*\\b(?:function|const|let|var|class)\\s+${escapeRegex(name)}\\b`,
                'm',
            ).test(whole);
            const exported = new RegExp(
                `\\bexport\\b[^\\n]*\\b${escapeRegex(name)}\\b`,
            ).test(whole);
            if (!declared || exported) continue;
        }
        out.add(name);
        if (out.size >= READER_CHECK_LIMITS.maxSymbols) break;
    }
    return [...out];
}

export const escapeRegex = (s: string) =>
    s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const TEST_PATH =
    /(^|\/)(tests?|__tests__|e2e|specs?|testdata|fixtures?|__mocks__)\/|(_test\.(go|py)|(^|\/)(test_[^/]+|conftest)\.py|\.(spec|test|e2e-spec|stories)\.[a-z]+)$/i;
const DOCS_PATH = /\.(md|mdx|rst|adoc|txt)$|(^|\/)docs?\//i;

export function readerKind(file: string): ReaderKind {
    if (TEST_PATH.test(file)) return 'test';
    if (DOCS_PATH.test(file)) return 'docs';
    return 'production';
}

/** The fix proposes to make a cookie httpOnly (hidden from page scripts). */
export function flipsHttpOnly(fix: string | undefined): boolean {
    if (!fix || !/http-?only/i.test(fix)) return false;
    return !/\b(not|never|without|instead of|no longer)\s+(set\s+|using\s+|add\s+)?http-?only/i.test(
        fix,
    );
}

/**
 * The fix also changes what the cookie holds or how it is named: what its
 * value is, its format or encoding, its name. The httpOnly rule says nothing
 * about a reader that parses the value, so such a fix is not judged by it.
 */
const CHANGES_VALUE =
    /\b(?:values?|format\w*|encod\w*|decod\w*|json|hex\w*|base-?64\w*|serializ\w*|pars\w*|renam\w*|shape|structure|payload|contents?|split\w*|prefix\w*|sign(?:ed|ing|s|ature)?|encrypt\w*|hash\w*)\b/i;

/**
 * The one change a rule here judges: the fix only makes a cookie httpOnly.
 * Any other change (or this one mixed with a change of value, format or
 * name) is not judged, and its readers are listed unchecked.
 */
export function onlyFlipsHttpOnly(fix: string | undefined): boolean {
    return flipsHttpOnly(fix) && !CHANGES_VALUE.test(fix ?? '');
}

const CLIENT_COOKIE_READ =
    /document\.cookie|\bgetCookies?\s*\(|\bcookies?\.get\s*\(|\bCookies\.get\s*\(/;

const rank = (p: ReaderPlace) =>
    p.clientRead ? 0 : p.kind === 'production' ? 1 : p.kind === 'test' ? 2 : 3;

/**
 * Who else reads what a finding's fix would change, by literal search of the
 * source at the scanned commit. Undefined (the finding is left as it is)
 * when a read or a search failed: a failed search must never read as "no
 * readers". Nothing to search is `unchecked` with no readers, never `clear`:
 * only a rule that judged the change (an httpOnly flip, against the cookie's
 * client reads) answers `clear` or `breaks-reader`.
 */
export async function checkReaders(
    finding: ReaderCheckFinding,
    commitSha: string,
    deps: ReaderCheckDeps,
): Promise<ReaderCheck | undefined> {
    try {
        return await run(finding, commitSha, deps);
    } catch {
        return undefined;
    }
}

async function run(
    finding: ReaderCheckFinding,
    commitSha: string,
    deps: ReaderCheckDeps,
): Promise<ReaderCheck | undefined> {
    if (!commitSha || !finding.filePath) return undefined;
    const whole = await deps.read(finding.filePath, 0, 0);
    if (typeof whole !== 'string' || !whole || whole.startsWith('Error:'))
        return undefined;
    const lines = whole.split('\n');
    const start = Math.max(1, finding.startLine);
    const end = Math.max(start, finding.endLine);
    const lang = langOf(finding.filePath);
    const call = enclosingCall(lines, start, end, !lang);
    const literals = keyedLiterals(lines, call.from, call.to);
    const symbols = scopedSymbols(finding.fix, lang, whole);
    if (!literals.length && !symbols.length) {
        const sha = deps.blobs.get(finding.filePath);
        return {
            status: 'unchecked',
            readers: [],
            totalReaders: 0,
            searchedLiterals: [],
            checked: 'source-only',
            commitSha,
            blobShas: sha ? { [finding.filePath]: sha } : {},
        };
    }

    const own = (file: string, line: number) =>
        file === finding.filePath && line >= start && line <= end;
    const hits = new Map<
        string,
        ReaderPlace & { text: string; cookie: boolean }
    >();
    const add = (file: string, line: number, text: string, cookie: boolean) => {
        if (own(file, line)) return;
        const key = `${file}:${line}`;
        const kept = hits.get(key);
        if (kept) {
            kept.cookie = kept.cookie || cookie;
            return;
        }
        hits.set(key, { file, line, kind: readerKind(file), text, cookie });
    };

    // A search cut short may have left the one client read out.
    let cut = false;
    const search = async (
        pattern: string,
        path: string,
        glob?: string,
    ): Promise<ReturnType<typeof parseRgOutput>> => {
        const out = await deps.grep(pattern, path, glob, {
            securityScan: true,
        });
        if (typeof out !== 'string' || out.trim().startsWith('Error:'))
            throw new Error('search failed');
        const rows = out.trimEnd().split('\n');
        if (
            rows.length > READER_CHECK_LIMITS.maxGrepLines ||
            /\[output truncated\]$/.test(rows[rows.length - 1])
        )
            cut = true;
        return parseRgOutput(
            rows.slice(0, READER_CHECK_LIMITS.maxGrepLines).join('\n'),
        );
    };

    for (const lit of literals) {
        for (const h of await search(`\\b${escapeRegex(lit.value)}\\b`, '.'))
            add(h.file, h.line, h.text, lit.kind === 'cookie');
    }
    const dir = finding.filePath.includes('/')
        ? finding.filePath.slice(0, finding.filePath.lastIndexOf('/'))
        : '.';
    for (const name of symbols) {
        if (lang === 'go') {
            for (const h of await search(
                `\\b${escapeRegex(name)}\\b`,
                dir,
                '*.go',
            )) {
                const hdir = h.file.includes('/')
                    ? h.file.slice(0, h.file.lastIndexOf('/'))
                    : '.';
                if (hdir === dir && h.file.endsWith('.go'))
                    add(h.file, h.line, h.text, false);
            }
        } else {
            const word = new RegExp(`\\b${escapeRegex(name)}\\b`);
            lines.forEach((text, i) => {
                if (word.test(text)) add(finding.filePath, i + 1, text, false);
            });
        }
    }

    // A client script reading the cookie by its name: only these hide behind
    // an httpOnly flag, and only a file marked 'use client' or a direct
    // document.cookie read is a page script.
    const places: ReaderPlace[] = [];
    const head = new Map<string, boolean>();
    for (const h of hits.values()) {
        const place: ReaderPlace = {
            file: h.file,
            line: h.line,
            kind: h.kind,
        };
        if (
            h.cookie &&
            h.kind === 'production' &&
            CLIENT_COOKIE_READ.test(h.text)
        ) {
            if (!head.has(h.file)) {
                const top = await deps.read(h.file, 1, 12).catch(() => '');
                head.set(h.file, opensWithUseClient(top));
            }
            if (head.get(h.file) || /document\.cookie/.test(h.text))
                place.clientRead = true;
        }
        places.push(place);
    }
    places.sort(
        (a, b) =>
            rank(a) - rank(b) ||
            a.file.localeCompare(b.file) ||
            a.line - b.line,
    );
    const readers = places.slice(0, READER_CHECK_LIMITS.maxReaders);
    // The httpOnly rule judges only a fix that does nothing else to a cookie
    // it found by name: a client read breaks it, none means it breaks none
    // of the places found. Every other fix is listed, not judged.
    const judged =
        onlyFlipsHttpOnly(finding.fix) &&
        literals.some((l) => l.kind === 'cookie');
    const breaks =
        flipsHttpOnly(finding.fix) && places.some((p) => p.clientRead);
    const status: ReaderCheck['status'] = breaks
        ? 'breaks-reader'
        : judged && !cut
          ? 'clear'
          : 'unchecked';

    const blobShas: Record<string, string> = {};
    for (const file of new Set([
        finding.filePath,
        ...readers.map((r) => r.file),
    ])) {
        const sha = deps.blobs.get(file);
        if (sha) blobShas[file] = sha;
    }
    return {
        status,
        ...(status === 'unchecked' ? {} : { judged: 'http-only' as const }),
        readers,
        totalReaders: places.length,
        searchedLiterals: [...literals.map((l) => l.value), ...symbols],
        checked: 'source-only',
        commitSha,
        blobShas,
    };
}
