import { parsedJson } from '@libs/runtime/contracts/json-text';
import { isDocumentation } from '@libs/runtime/entry-points/no-effect';

import { type LeafChange, leafChanges } from '@libs/runtime/run/leaf-changes';

import type { GateDecision, GateStep } from './gate';
import { isMeasureField } from './gate';
import { HTML_TEXT_FIELD } from './html-fields';

// A difference the PR's own diff spells out is the change the PR means, not a
// regression (planner-eval.md, demo-nextjs#2). The gate reads it
// from the diff's text alone, never from the agent or the PR's description:
// every field that differs must be a literal a changed block of the diff
// removes (main's value) with its counterpart added in the same block (the
// PR's value). A field the diff does not explain keeps the finding, so a
// literal the diff never touches that changes is still a regression.
//
// The diff is the PR author's text, so an explanation must be specific to
// what the probe read, never a coincidence another line of the diff happens
// to share. When in doubt the finding stays a regression:
// - the status is never explained: a route that moves to another status is
//   a regression whatever a line of the diff says (a query parameter the PR
//   introduces is a separate rule, decideNewQueryParam, at the end);
// - a literal must be distinctive: at least 4 characters with a letter, never
//   a number, a boolean or null (a JSON value that is not a string is never
//   explained);
// - a one-word JSON value is explained only by a line that also names its key;
// - only code counts: a comment (a whole row, the inside of a block comment
//   or a Python docstring, or the part of a row after its comment opens), a
//   test file or a project document (README, changelog) explains nothing;
// - only a file the probed route is declared in counts (the caller's
//   `reachableFiles`): a decoy in a file no route reaches, a doc or a
//   `.txt` explains nothing;
// - a one-word value counts only as a whole string literal on a row that
//   names its key in key position (`role: "x"`, `"role": "x"`,
//   `role = "x"`), never a key or a value inside another string;
// - a JSON key the PR's answer gains (a field main does not have, or a key
//   each element of a list gains) is explained when an added row of a
//   reachable file names it in key position (`discount: x`) or puts it into
//   a string literal a removed row held (a query's column list), and no removed
//   row of that file holds it (kr-shop #50). A removed field, a changed
//   value, an element a list gains or a key shorter than 3 characters is not.

/** One difference the diff explains: what main showed, what the PR shows, and the added line that says so. */
export interface IntendedChange {
    /** The compared field (`step.2.value`, `json.status`, `json.userName`). */
    field: string;
    /** Main's literal, as a removed line of the diff holds it (a key name for a renamed field), cut to 200 characters. */
    base: string;
    /** The PR's literal, as the added line holds it, cut to 200 characters. */
    pr: string;
    file: string;
    /** The added line's 1-based line in the PR's file. */
    line: number;
}

export interface IntendedChangeDiffFile {
    path: string;
    patch?: string;
    /** The file after the change, when the product sent it: where a block comment or a docstring opened above the hunk. */
    content?: string;
}

/** A run of removed and added rows between two context rows of a hunk: the rows that replace each other. */
interface ChangeBlock {
    file: string;
    removed: string[];
    added: Array<{ text: string; line: number }>;
}

const VALUE_CHARS = 200;
const clip = (s: string) => (s.length > VALUE_CHARS ? s.slice(0, VALUE_CHARS) : s);
const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Test code: what it asserts is not what the app answers. */
const TEST_PATH = [/\.(spec|test|e2e)\.[cm]?[jt]sx?$/, /(^|\/)(__tests__|__mocks__|tests?|spec|e2e|fixtures?)\//, /_test\.(go|py)$/, /(^|\/)test_[^/]*\.py$/];
/** Files whose `#` starts a comment (in markup it starts a heading, in CSS a selector). */
const HASH_COMMENT = /(\.(py|rb|sh|bash|zsh|ya?ml|toml|ini|cfg|conf|pl|r|ex|exs|tf|properties)$|(^|\/)Dockerfile[^/]*$)/i;
/** Files whose `--` starts a comment. */
const DASH_COMMENT = /\.(sql|lua|hs)$/i;
/** Files where a leading `*` continues a block comment (in Markdown it is a list item). */
const C_LIKE = /\.([cm]?[jt]sx?|go|java|kt|kts|scala|c|h|cc|cpp|hpp|cs|swift|rs|php|dart|css|scss|less)$/i;

/** Files whose `<!-- -->` is a comment. */
const MARKUP = /\.(html?|vue|svelte|xml|mdx?)$/i;
const PYTHON = /\.py$/i;

type CommentLanguage = 'c' | 'python' | 'hash' | 'dash' | 'markup' | 'plain';
const languageOf = (path: string): CommentLanguage =>
    PYTHON.test(path) ? 'python' : HASH_COMMENT.test(path) ? 'hash' : DASH_COMMENT.test(path) ? 'dash' : C_LIKE.test(path) ? 'c' : MARKUP.test(path) ? 'markup' : 'plain';

/** Where a file's text is between rows: inside a block comment or docstring (its closing token), or a multi-line string (code). */
interface CommentState {
    comment?: string;
    string?: string;
}

/**
 * The code of one row once its comments are taken out, and the state the
 * next row starts in: line and block comments, Python docstrings (a
 * triple-quoted string that opens a statement), strings kept as code. A
 * leading `*` in a C-like file continues a block comment whose opening the
 * hunk does not show.
 */
function codeOfRow(lang: CommentLanguage, text: string, state: CommentState): string {
    if (lang === 'plain') return text;
    let out = '';
    let i = 0;
    if (!state.comment && !state.string && lang === 'c' && /^\s*\*(?!\/)/.test(text)) return '';
    while (i < text.length) {
        if (state.comment) {
            const end = text.indexOf(state.comment, i);
            if (end < 0) return out;
            i = end + state.comment.length;
            state.comment = undefined;
            continue;
        }
        if (state.string) {
            const end = text.indexOf(state.string, i);
            if (end < 0) return out + text.slice(i);
            out += text.slice(i, end + state.string.length);
            i = end + state.string.length;
            state.string = undefined;
            continue;
        }
        const rest = text.slice(i);
        if (lang === 'python' && (rest.startsWith('"""') || rest.startsWith("'''"))) {
            const quote = rest.slice(0, 3);
            // A triple-quoted string that opens the statement is a docstring; after `=`, `(` or `return` it is a value.
            if (!out.trim()) state.comment = quote;
            else {
                out += quote;
                state.string = quote;
            }
            i += 3;
            continue;
        }
        const ch = text[i];
        if (ch === '"' || ch === "'" || (ch === '`' && lang === 'c')) {
            let j = i + 1;
            while (j < text.length && text[j] !== ch) j += text[j] === '\\' ? 2 : 1;
            out += text.slice(i, Math.min(j + 1, text.length));
            i = j + 1;
            continue;
        }
        if ((lang === 'c' && rest.startsWith('//')) || ((lang === 'python' || lang === 'hash') && ch === '#') || (lang === 'dash' && rest.startsWith('--'))) return out;
        if ((lang === 'c' || lang === 'dash' || lang === 'markup') && rest.startsWith('/*')) {
            state.comment = '*/';
            i += 2;
            continue;
        }
        if ((lang === 'markup' || lang === 'c') && rest.startsWith('<!--')) {
            state.comment = '-->';
            i += 4;
            continue;
        }
        out += ch;
        i++;
    }
    return out;
}

/** A row with no code left once its comments are out (a JSX comment leaves only its braces). */
const isBlank = (code: string) => /^[\s{}]*$/.test(code);

/** The code of every line of a whole file, 1-based, read from its first line. */
function codeByLine(path: string, content: string): string[] {
    const lang = languageOf(path);
    const state: CommentState = {};
    return ['', ...content.split('\n').map((l) => codeOfRow(lang, l, state))];
}

/** A file whose change cannot be what the app answers: a test or a project document. */
const explainsNothing = (path: string) => isDocumentation(path) || TEST_PATH.some((t) => t.test(path));

/**
 * The change blocks of each file's unified diff, as code: every comment is
 * taken out of each row (a row with nothing left is no row of the block),
 * so a literal in a comment explains nothing. The state of a block comment
 * or docstring is followed through the hunk on each side, and from the
 * file's first line when its content came with the diff. A patch that does
 * not parse adds none; test files and project documents add none.
 */
export function changeBlocksOf(files: readonly IntendedChangeDiffFile[], opts: { additions?: boolean } = {}): ChangeBlock[] {
    const blocks: ChangeBlock[] = [];
    for (const f of files) {
        if (!f.patch || explainsNothing(f.path)) continue;
        const lang = languageOf(f.path);
        const headCode = f.content !== undefined ? codeByLine(f.path, f.content) : undefined;
        let head = 0;
        let inHunk = false;
        let open: ChangeBlock | undefined;
        let onBase: CommentState = {};
        let onHead: CommentState = {};
        const close = () => {
            // With `additions`, a block that only adds rows is kept too (an added key often sits on a row of its own).
            if (open && open.added.length && (open.removed.length || opts.additions)) blocks.push(open);
            open = undefined;
        };
        for (const row of f.patch.split('\n')) {
            const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row);
            if (hunk) {
                close();
                head = Number(hunk[1]) || 0;
                inHunk = true;
                // Nothing says what opened above the hunk but the file itself.
                onBase = {};
                onHead = {};
                continue;
            }
            if (!inHunk || row.startsWith('\\')) continue;
            const text = row.slice(1);
            if (row[0] === '+') {
                const fromPatch = codeOfRow(lang, text, onHead);
                const code = headCode?.[head] ?? fromPatch;
                if (isBlank(code)) {
                    head++;
                    continue;
                }
                open ??= { file: f.path, removed: [], added: [] };
                open.added.push({ text: code, line: head++ });
                continue;
            }
            if (row[0] === '-') {
                const code = codeOfRow(lang, text, onBase);
                if (isBlank(code)) continue;
                open ??= { file: f.path, removed: [], added: [] };
                open.removed.push(code);
                continue;
            }
            codeOfRow(lang, text, onBase);
            codeOfRow(lang, text, onHead);
            close();
            head++;
        }
        close();
    }
    return blocks;
}

/** A row's string literals and the code between them, in order. */
function segmentsOf(code: string): Array<{ string: boolean; text: string }> {
    const out: Array<{ string: boolean; text: string }> = [];
    let i = 0;
    let codeStart = 0;
    while (i < code.length) {
        const ch = code[i];
        if (ch !== '"' && ch !== "'" && ch !== '`') {
            i++;
            continue;
        }
        if (i > codeStart) out.push({ string: false, text: code.slice(codeStart, i) });
        let j = i + 1;
        while (j < code.length && code[j] !== ch) j += code[j] === '\\' ? 2 : 1;
        out.push({ string: true, text: code.slice(i + 1, Math.min(j, code.length)) });
        i = j + 1;
        codeStart = i;
    }
    if (codeStart < code.length) out.push({ string: false, text: code.slice(codeStart) });
    return out;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Whether the row names `key` where a key goes: a token of its code
 * followed by `:` or `=` (`role: x`, `role = x`, `.role = x`), or a string
 * that is the key whole followed by `:` or `]` (`"role": x`, `["role"] = x`).
 * Never a key inside another string (`log("role: admin")`).
 */
function namesKey(code: string, key: string): boolean {
    const segments = segmentsOf(code);
    const token = new RegExp(`(?:^|[^A-Za-z0-9_$])${escapeRegExp(key)}\\s*(?:\\?\\s*)?[:=](?!=)`);
    return segments.some((s, i) => (s.string ? norm(s.text) === key && /^\s*[:\]]/.test(segments[i + 1]?.text ?? '') : token.test(s.text)));
}

/** Whether the row holds `literal` as one whole string literal (`"admin"`), never inside a longer one. */
const holdsString = (code: string, literal: string) => segmentsOf(code).some((s) => s.string && norm(s.text) === norm(literal));

const WORD = /[A-Za-z0-9_]/;

/** Whether `line` holds `literal` as a whole token: no word character glued to a word-character edge. */
function holds(line: string, literal: string): boolean {
    const text = norm(line);
    const lit = norm(literal);
    if (!lit) return false;
    for (let at = text.indexOf(lit); at >= 0; at = text.indexOf(lit, at + 1)) {
        const before = text[at - 1];
        const after = text[at + lit.length];
        const gluedBefore = before !== undefined && WORD.test(before) && WORD.test(lit[0]);
        const gluedAfter = after !== undefined && WORD.test(after) && WORD.test(lit[lit.length - 1]);
        if (!gluedBefore && !gluedAfter) return true;
    }
    return false;
}

/** A literal specific enough to point at what the probe read: 4 characters or more, with a letter, not a number, a boolean or null. */
function isDistinctive(literal: string): boolean {
    const t = norm(literal);
    if (t.length < 4 || !/\p{L}/u.test(t)) return false;
    if (/^(true|false|null|nil|none|undefined|nan|infinity)$/i.test(t)) return false;
    return !/^[-+]?(0x[0-9a-f]+|\d[\d_.,]*(e[-+]?\d+)?)$/i.test(t);
}

/** Whether `line` holds `literal` outside every occurrence of `other` (one literal may contain the other). */
const holdsOutside = (line: string, literal: string, other: string) => holds(norm(line).split(norm(other)).join('\u0000'), literal);

/**
 * The added row that replaces `base` with `pr`: one block whose removed rows
 * hold main's literal and whose added rows no longer do, and whose added rows
 * hold the PR's literal that its removed rows did not. With `key`, the added
 * row must also name it, and a removed row holding main's literal too.
 * Literals that are not distinctive are never explained.
 */
function explainPair(base: string, pr: string, blocks: ChangeBlock[], key?: string): { file: string; line: number } | undefined {
    if (!norm(base) || !norm(pr) || norm(base) === norm(pr)) return undefined;
    if (!isDistinctive(base) || !isDistinctive(pr)) return undefined;
    // With a key (a one-word value), the value is a whole string literal on a row that names the key in key position.
    const said = (row: string, literal: string) => (key ? holdsString(row, literal) && namesKey(row, key) : holds(row, literal));
    for (const b of blocks) {
        if (!b.removed.some((r) => said(r, base)) || b.added.some((a) => holdsOutside(a.text, base, pr))) continue;
        if (b.removed.some((r) => holdsOutside(r, pr, base))) continue;
        const added = b.added.find((a) => said(a.text, pr));
        if (added) return { file: b.file, line: added.line };
    }
    return undefined;
}

const wordsOf = (text: string): string[] => text.match(/[A-Za-z0-9_$]+/g) ?? [];
const stringsOf = (code: string) => segmentsOf(code).filter((s) => s.string).map((s) => s.text);

/**
 * Whether the added row's string literal is a removed row's literal with
 * `word` put in, and nothing else changed (a query's column list gains
 * `status`): its words, every `word` taken out, are the removed literal's
 * words in order. A word that only shows in a new message is not added there.
 */
const addsWordToString = (added: string, removed: readonly string[], word: string) => {
    const before = removed.flatMap(stringsOf).map((t) => wordsOf(t).join(' '));
    return stringsOf(added).some((t) => {
        const words = wordsOf(t);
        return words.includes(word) && before.includes(words.filter((w) => w !== word).join(' '));
    });
};

/**
 * The added row that adds the JSON key `key` to an answer: a row of a block
 * (pure additions included, `changeBlocksOf` with `additions`) that names
 * the key in key position or puts it as a word into a string literal a
 * removed row of the block held (a column a query starts selecting), in a
 * file none of whose removed rows holds it (a moved or reworded line
 * adds nothing). A key shorter than 3 characters or with no letter is never
 * explained.
 */
function explainAddedKey(key: string, blocks: readonly ChangeBlock[]): { file: string; line: number } | undefined {
    if (key.length < 3 || !/\p{L}/u.test(key)) return undefined;
    const removedIn = new Set(blocks.filter((b) => b.removed.some((r) => holds(r, key))).map((b) => b.file));
    for (const b of blocks) {
        if (removedIn.has(b.file)) continue;
        const added = b.added.find((a) => namesKey(a.text, key) || addsWordToString(a.text, b.removed, key));
        if (added) return { file: b.file, line: added.line };
    }
    return undefined;
}

/** The key a leaf path ends with (`[0].status` gives `status`); undefined when it ends with an index or a quoted key. */
const lastKeyOfLeaf = (path: string): string | undefined => {
    if (path.endsWith(']')) return undefined;
    const key = path.split('.').pop();
    return key && /^[A-Za-z_$][A-Za-z0-9_$-]*$/.test(key) ? key : undefined;
};

/** An added leaf whose key the diff adds (`explainAddedKey`); every other leaf is undefined. */
function explainAddedLeaf(leaf: LeafChange, blocks: readonly ChangeBlock[]): { file: string; line: number } | undefined {
    if (leaf.kind !== 'added' || leaf.base !== undefined) return undefined;
    const key = lastKeyOfLeaf(leaf.path);
    return key ? explainAddedKey(key, blocks) : undefined;
}

/**
 * The JSON fields only the PR has, when the diff adds each one's key: the
 * first segment of the path main has no field under is the added key, and
 * it must be a name, never an array index (an element a list gains).
 */
function explainAdditions(prOnly: readonly string[], base: Record<string, string>, blocks: readonly ChangeBlock[]): IntendedChange[] | undefined {
    const onBase = new Set<string>();
    for (const f of Object.keys(base)) {
        const parts = f.split('.');
        for (let i = 1; i <= parts.length; i++) onBase.add(parts.slice(0, i).join('.'));
    }
    const out: IntendedChange[] = [];
    const seen = new Set<string>();
    for (const f of prOnly) {
        const parts = f.split('.');
        let root: string | undefined;
        for (let i = 2; i <= parts.length && !root; i++) if (!onBase.has(parts.slice(0, i).join('.'))) root = parts.slice(0, i).join('.');
        if (!root) return undefined;
        if (seen.has(root)) continue;
        seen.add(root);
        const key = root.slice(root.lastIndexOf('.') + 1);
        if (/^\d+$/.test(key)) return undefined;
        const at = explainAddedKey(key, blocks);
        if (!at) return undefined;
        out.push({ field: root, base: '', pr: clip(key), ...at });
    }
    return out;
}

/**
 * A JSON field that holds an object or an array on both sides whose every
 * differing leaf is a key the diff adds (each order gains `status`); any
 * other leaf (a changed or removed value, an element a list gains) leaves it
 * unexplained, as does a leaf diff cut by its caps.
 */
function explainAddedLeaves(field: string, base: string, pr: string, blocks: readonly ChangeBlock[]): IntendedChange[] | undefined {
    const container = (text: string) => {
        const parsed = parsedJson(text);
        return parsed.ok && parsed.value !== null && typeof parsed.value === 'object';
    };
    if (!container(base) || !container(pr)) return undefined;
    const { leaves, truncated } = leafChanges(base, pr, field === 'json' ? {} : { prefix: field.slice('json.'.length) });
    if (truncated || !leaves.length) return undefined;
    const out: IntendedChange[] = [];
    for (const leaf of leaves) {
        const at = explainAddedLeaf(leaf, blocks);
        if (!at) return undefined;
        out.push({ field: leaf.path.startsWith('[') ? `json${leaf.path}` : `json.${leaf.path}`, base: '', pr: clip(lastKeyOfLeaf(leaf.path)!), ...at });
    }
    return out;
}

/** What differs between two texts once their common leading and trailing parts are set aside, by `split`. */
function delta(base: string[], pr: string[]): [string[], string[]] {
    let start = 0;
    while (start < base.length && start < pr.length && norm(base[start]) === norm(pr[start])) start++;
    let end = 0;
    while (end < base.length - start && end < pr.length - start && norm(base[base.length - 1 - end]) === norm(pr[pr.length - 1 - end])) end++;
    return [base.slice(start, base.length - end), pr.slice(start, pr.length - end)];
}

/**
 * A text an expectText or getAttribute step read on each side: the lines
 * that differ, paired one to one, each explained whole or, failing that, by
 * the words that differ inside it.
 */
function explainText(field: string, base: string, pr: string, blocks: ChangeBlock[]): IntendedChange[] | undefined {
    const [b, p] = delta(base.split('\n'), pr.split('\n'));
    if (!b.length || b.length !== p.length) return undefined;
    const out: IntendedChange[] = [];
    for (let i = 0; i < b.length; i++) {
        let pair: [string, string] = [norm(b[i]), norm(p[i])];
        let at = explainPair(pair[0], pair[1], blocks);
        if (!at) {
            const [bw, pw] = delta(pair[0].split(' '), pair[1].split(' '));
            if (!bw.length || !pw.length) return undefined;
            pair = [bw.join(' '), pw.join(' ')];
            at = explainPair(pair[0], pair[1], blocks);
        }
        if (!at) return undefined;
        out.push({ field, base: clip(pair[0]), pr: clip(pair[1]), ...at });
    }
    return out;
}

/** A compared JSON value as the source would write it, when it is a string; undefined for a number, a boolean, null or a value that does not parse. */
function stringLiteralOf(value: string): string | undefined {
    try {
        const v = JSON.parse(value);
        return typeof v === 'string' ? v : undefined;
    } catch {
        return undefined;
    }
}

/** The key a JSON field's value sits under: its last path segment that is not an array index. */
function jsonKeyOf(field: string): string | undefined {
    const parts = field.split('.').slice(1);
    for (let i = parts.length - 1; i >= 0; i--) if (!/^\d+$/.test(parts[i])) return parts[i];
    return undefined;
}

const JSON_FIELD = /^json\./;

/**
 * The JSON fields present on one side only, by the key the diff renamed: the
 * first segment of the path that the other side has no field under. A key
 * renamed with every value under it unchanged, removed and added in one
 * block, is explained; any other one-sided field is not.
 */
function explainRenames(baseOnly: string[], prOnly: string[], base: Record<string, string>, pr: Record<string, string>, blocks: ChangeBlock[]): IntendedChange[] | undefined {
    const prefixes = (fields: Record<string, string>) => {
        const out = new Set<string>();
        for (const f of Object.keys(fields)) {
            const parts = f.split('.');
            for (let i = 1; i <= parts.length; i++) out.add(parts.slice(0, i).join('.'));
        }
        return out;
    };
    const renamedRoot = (field: string, other: Set<string>) => {
        const parts = field.split('.');
        for (let i = 2; i <= parts.length; i++) if (!other.has(parts.slice(0, i).join('.'))) return parts.slice(0, i).join('.');
        return undefined;
    };
    const onBase = prefixes(base);
    const onPr = prefixes(pr);
    const group = (fields: string[], other: Set<string>) => {
        const roots = new Map<string, string[]>();
        for (const f of fields) {
            const root = renamedRoot(f, other);
            if (!root) return undefined;
            roots.set(root, [...(roots.get(root) ?? []), f]);
        }
        return roots;
    };
    const baseRoots = group(baseOnly, onPr);
    const prRoots = group(prOnly, onBase);
    if (!baseRoots || !prRoots || baseRoots.size !== prRoots.size) return undefined;
    const lastKey = (root: string) => root.slice(root.lastIndexOf('.') + 1);
    const parent = (root: string) => root.slice(0, root.lastIndexOf('.'));
    const out: IntendedChange[] = [];
    const used = new Set<string>();
    for (const [bRoot, bFields] of baseRoots) {
        const match = [...prRoots.keys()].find((pRoot) => {
            if (used.has(pRoot) || parent(pRoot) !== parent(bRoot)) return false;
            const pFields = prRoots.get(pRoot)!;
            if (pFields.length !== bFields.length) return false;
            // The values under the key are unchanged: only its name moved.
            return bFields.every((f) => pr[pRoot + f.slice(bRoot.length)] === base[f]) && !!explainPair(lastKey(bRoot), lastKey(pRoot), blocks);
        });
        if (!match) return undefined;
        used.add(match);
        out.push({ field: bRoot, base: clip(lastKey(bRoot)), pr: clip(lastKey(match)), ...explainPair(lastKey(bRoot), lastKey(match), blocks)! });
    }
    return out;
}

/** The kind of a probe's step, as its single key names it (probe.schema.ts BrowserStepSchema). */
export const browserStepKindsOf = (steps: ReadonlyArray<Record<string, unknown>>): string[] => steps.map((s) => Object.keys(s)[0] ?? '');

/**
 * The step outcomes of a browser probe (`ok`, `fail:<why>` per step): every
 * index where the sides part is an expectText whose read text the diff
 * explains (`ok` against `fail:mismatch`), or a step the runner skipped after
 * it (`skippedAt`). Skipped steps other than screenshots are steps one side
 * never played: `unplayed` lists them, and nothing after the change was
 * compared there.
 */
function explainSteps(base: string, pr: string, explainedValues: Set<number>, kinds: readonly string[] | undefined): { skippedAt: Set<number>; unplayed: number[] } | undefined {
    const b = base.split(',');
    const p = pr.split(',');
    if (b.length !== p.length) return undefined;
    const skippedAt = new Set<number>();
    const unplayed: number[] = [];
    let changedAt: number | undefined;
    for (let i = 0; i < b.length; i++) {
        if (b[i] === p[i]) continue;
        const pair = new Set([b[i], p[i]]);
        if (pair.has('ok') && pair.has('fail:mismatch') && explainedValues.has(i) && (!kinds || kinds[i] === 'expectText')) {
            changedAt ??= i;
            continue;
        }
        if (changedAt !== undefined && i > changedAt && pair.has('fail:skipped') && pair.has('ok')) {
            skippedAt.add(i);
            if (kinds?.[i] !== 'screenshot') unplayed.push(i);
            continue;
        }
        return undefined;
    }
    return { skippedAt, unplayed };
}

/**
 * A `behavior_change` finding whose every differing field the diff explains
 * becomes the PR's intended change: the finding is kept, with `intendedChange`
 * (main's and the PR's literal and the added line), and the caller marks its
 * intent `intended` (it never fails the check, and never reads as success:
 * run-state.ts decideRunVerdict). Explained fields are an expectText or
 * getAttribute value (`step.N.value`), an HTML page's visible text
 * (`html.text`, line by line as a step's value), and a JSON string value or
 * key (`json.*`); the step outcomes follow from an explained value; pixels
 * follow from what the steps read. Anything else (the status, a JSON number,
 * boolean or null, a body digest, an HTML page's markup skeleton, a row
 * count, a network or console count, a value the diff does not change, a
 * literal that is not distinctive) leaves the decision as it was.
 *
 * When the change made one side skip later steps other than a screenshot,
 * those steps never ran there: the probe is `inconclusive`, with the
 * explained change kept, instead of a regression or a settled entry point.
 */
export function decideIntendedChange<D extends GateDecision>(
    decision: D,
    steps: GateStep[],
    opts: {
        diff: readonly IntendedChangeDiffFile[];
        /**
         * The changed files the probed route is declared in (its entry
         * point's file): only their blocks explain. Empty (a probe covering
         * no entry point of the diff, or one reached only through the agent's
         * mapping): nothing is explained.
         */
        reachableFiles: readonly string[];
        browserStepKinds?: readonly string[];
    },
): D {
    if (decision.kind !== 'verdict' || decision.verdict !== 'finding' || decision.findingKind !== 'behavior_change') return decision;
    const observer = steps.filter((s) => s.executor === 'observer' && s.transport === 'ok' && s.vmHealth === 'ok' && !s.timedOut);
    const base = observer.filter((s) => s.side === 'base').sort((a, b) => a.round - b.round)[0];
    const pr = observer.filter((s) => s.side === 'pr').sort((a, b) => a.round - b.round)[0];
    const differing = decision.differingFields;
    if (!base || !pr || !differing.length) return decision;
    const reachable = new Set(opts.reachableFiles);
    const files = opts.diff.filter((f) => reachable.has(f.path));
    const blocks = changeBlocksOf(files);
    // An added key often sits on a row of its own: its rule reads the blocks that only add rows too.
    const additionBlocks = changeBlocksOf(files, { additions: true });
    if (!additionBlocks.length) return decision;

    const changes: IntendedChange[] = [];
    const explainedValues = new Set<number>();
    const baseOnly: string[] = [];
    const prOnly: string[] = [];
    /** Steps whose value one side has and the other does not: only a step that side skipped explains it. */
    const readOnOneSide: number[] = [];
    for (const field of differing) {
        if (field === 'steps' || isMeasureField(field)) continue;
        const b = base.fields[field];
        const p = pr.fields[field];
        if (JSON_FIELD.test(field) && (b === undefined) !== (p === undefined)) {
            (b === undefined ? prOnly : baseOnly).push(field);
            continue;
        }
        const value = /^step\.(\d{1,2})\.value$/.exec(field);
        if (value && (b === undefined) !== (p === undefined)) {
            readOnOneSide.push(Number(value[1]));
            continue;
        }
        if (b === undefined || p === undefined) return decision;
        if (value || field === HTML_TEXT_FIELD) {
            const explained = explainText(field, b, p, blocks);
            if (!explained) return decision;
            changes.push(...explained);
            if (value) explainedValues.add(Number(value[1]));
            continue;
        }
        // The status is never explained (see the top of this file), nor any field that is not a JSON value.
        if (field === 'json') {
            // The whole answer is one object or list (`GET /orders`): only its added keys can be explained.
            const added = explainAddedLeaves(field, b, p, additionBlocks);
            if (!added) return decision;
            changes.push(...added);
            continue;
        }
        if (!JSON_FIELD.test(field)) return decision;
        const bl = stringLiteralOf(b);
        const pl = stringLiteralOf(p);
        if (bl === undefined || pl === undefined) {
            // An object or a list whose every differing leaf is a key the diff adds (each order gains `status`).
            const added = explainAddedLeaves(field, b, p, additionBlocks);
            if (!added) return decision;
            changes.push(...added);
            continue;
        }
        // A one-word value is a common token: the changed line must name the key it sits under.
        const oneWord = !/\s/.test(norm(bl)) || !/\s/.test(norm(pl));
        const key = oneWord ? jsonKeyOf(field) : undefined;
        if (oneWord && !key) return decision;
        const at = explainPair(bl, pl, blocks, key);
        if (!at) return decision;
        changes.push({ field, base: clip(norm(bl)), pr: clip(norm(pl)), ...at });
    }
    if (baseOnly.length || prOnly.length) {
        // Fields only the PR has: keys the diff adds. Any field main loses goes through the rename rule, never this one.
        const renamed = baseOnly.length ? explainRenames(baseOnly, prOnly, base.fields, pr.fields, blocks) : explainAdditions(prOnly, base.fields, additionBlocks);
        if (!renamed) return decision;
        changes.push(...renamed);
    }
    if (!changes.length) return decision;

    let skipped: number[] = [];
    if (differing.includes('steps')) {
        const outcome = explainSteps(base.fields.steps ?? '', pr.fields.steps ?? '', explainedValues, opts.browserStepKinds);
        if (!outcome || readOnOneSide.some((i) => !outcome.skippedAt.has(i))) return decision;
        skipped = outcome.unplayed;
    } else if (readOnOneSide.length) return decision;

    const first = changes[0];
    const more = changes.length > 1 ? ` (and ${changes.length - 1} more)` : '';
    const said = first.base === '' ? `"${first.pr}" added on the PR, as ${first.file}:${first.line} adds it${more}` : `"${first.base}" on main, "${first.pr}" on the PR, as ${first.file}:${first.line} changes it${more}`;
    if (skipped.length) {
        const { findingKind: _kind, ...rest } = decision;
        return {
            ...rest,
            verdict: 'inconclusive',
            reason: `changed as the PR intended (${said}), but one side skipped step${skipped.length > 1 ? 's' : ''} ${skipped.map((i) => i + 1).join(', ')} after it, so nothing after the change was compared`,
            intendedChange: changes,
        } as D;
    }
    return { ...decision, reason: `changed as the PR intended: ${said}`, intendedChange: changes } as D;
}

/**
 * The diff-spelled string rule, applied to one leaf of an object or array
 * field (docs/runtime/monorepo-speed-and-targeting.md section 3): a leaf whose
 * two values are strings is spelled by the diff when one change block of a
 * file the probed route is declared in removes main's literal and adds the
 * PR's, with the same strictness as a whole field (`explainPair`, a one-word
 * value only on a row that names its key). An added leaf is spelled when the
 * diff adds its key (`explainAddedKey`, kr-shop #50). Removed and reordered
 * leaves, an element a list gains and other values that are not strings are
 * never spelled.
 */
export function leafSpelledByDiff(opts: { diff: readonly IntendedChangeDiffFile[]; reachableFiles: readonly string[] }): (leaf: LeafChange) => boolean {
    const reachable = new Set(opts.reachableFiles);
    const files = opts.diff.filter((f) => reachable.has(f.path));
    const blocks = changeBlocksOf(files);
    const additionBlocks = changeBlocksOf(files, { additions: true });
    return (leaf) => {
        if (leaf.kind === 'added') return explainAddedLeaf(leaf, additionBlocks) !== undefined;
        if (!blocks.length || leaf.kind !== 'changed' || leaf.base === undefined || leaf.pr === undefined) return false;
        const bl = stringLiteralOf(leaf.base);
        const pl = stringLiteralOf(leaf.pr);
        if (bl === undefined || pl === undefined) return false;
        const oneWord = !/\s/.test(norm(bl)) || !/\s/.test(norm(pl));
        // A leaf path spells indexes in brackets (`details[0].paths[0]`): the key is the last name, indexes taken out.
        const key = oneWord ? leaf.path.replace(/\[\d+\]/g, '').split('.').pop() || undefined : undefined;
        if (oneWord && !key) return false;
        return explainPair(bl, pl, blocks, key) !== undefined;
    };
}

/**
 * Where a row reads the request's query string: `req.query`, `ctx.query`,
 * `searchParams`, Flask's `request.args`, Django's `request.GET`,
 * `query_params`, Go's `Query("x")` and `URL.Query()`, Spring's
 * `@RequestParam`, JAX-RS's `@QueryParam`, a servlet's `getParameter(`.
 */
const QUERY_READ = /\b(?:req|request|ctx|context)\.(?:query|args|GET|query_params)\b|\bsearchParams\b|\bQuery(?:Param)?\s*\(|@(?:RequestParam|QueryParam)\b|\bgetParameter\s*\(/;
/** The whole query object handed on (`find(req.query)`): what reads it is code the diff may not show. Destructuring one name is not. */
const WHOLE_QUERY = /\b(?:req|request|ctx|context)\.(?:query|args|GET|query_params)\b(?!\s*[.[])/;
const DESTRUCTURED = /\}\s*=\s*(?:req|request|ctx|context)\.(?:query|args|GET|query_params)\b/;

/** Whether one row of code reads `name` from the request's query string. */
const readsQueryParam = (code: string, name: string) => QUERY_READ.test(code) && holds(code, name);
const handsWholeQuery = (code: string) => WHOLE_QUERY.test(code) && !DESTRUCTURED.test(code);

/** The query parameter names of a request path (`/a?x=1&y` gives x and y). */
function queryParamsOf(request: string): string[] {
    const at = request.indexOf('?');
    if (at < 0) return [];
    const query = request.slice(at + 1).split('#', 1)[0];
    // A name is ASCII (the filter below): an escape decodes only to an ASCII character, and any other escape
    // (malformed, or a byte of a multi-byte character) leaves a % the filter drops.
    const names = query.split('&').map((pair) => pair.split('=', 1)[0].replace(/%([0-7][0-9A-Fa-f])/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))));
    return [...new Set(names.filter((n) => /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(n)))];
}

const isValidationRefusal = (status: string | undefined) => status === '400' || status === '422';
const is2xx = (status: string | undefined) => status !== undefined && /^2\d\d$/.test(status);

/**
 * The added row, in a file the probed route is declared in, that starts
 * reading `name` from the query string main never read there: no removed row
 * of those files reads it, and in the file after the change every row that
 * reads it, or that hands the whole query on, is an added row. Needs the
 * file's content: without it, what main reads outside the hunks is unknown.
 */
function introducedQueryRead(name: string, files: readonly IntendedChangeDiffFile[]): { file: string; line: number } | undefined {
    const blocks = changeBlocksOf(files, { additions: true });
    if (blocks.some((b) => b.removed.some((r) => readsQueryParam(r, name) || handsWholeQuery(r)))) return undefined;
    let found: { file: string; line: number } | undefined;
    for (const f of files) {
        if (f.content === undefined || explainsNothing(f.path)) continue;
        const added = new Set(blocks.filter((b) => b.file === f.path).flatMap((b) => b.added.map((a) => a.line)));
        const code = codeByLine(f.path, f.content);
        for (let line = 1; line < code.length; line++) {
            const reads = readsQueryParam(code[line], name);
            if (!reads && !handsWholeQuery(code[line])) continue;
            if (!added.has(line)) return undefined;
            if (reads) found ??= { file: f.path, line };
        }
    }
    return found;
}

/**
 * A query parameter the PR introduces is new behavior, not a regression
 * (calibration, a filter a PR adds and describes): main never read the
 * parameter, so it answered the request as if the parameter were absent,
 * and the PR refusing a value it does not take breaks nothing a caller relied
 * on. A `behavior_change` finding is marked the PR's intended change, with
 * the status on each side and the row that reads the parameter, only when
 * all of these hold, and is otherwise returned unchanged:
 *
 * - the probe's request names a query parameter that an added row of a file
 *   the probed route is declared in reads from the query string, that no
 *   removed row reads, and that no kept row of that file reads (the file's
 *   content came with the diff; none of its kept rows hands the whole query
 *   to other code either: `introducedQueryRead`);
 * - the PR's description or title names it as a query (`?name=` or `&name=`);
 * - every healthy base round answered 2xx and every healthy PR round 400 or
 *   422: the PR refused the request before its other code ran, so a break of
 *   the request without the parameter cannot hide behind this one (another
 *   answer, a 404 or a 5xx, stays the finding it was).
 *
 * Code the route reaches in other files is not read: a middleware that read
 * the parameter on main would be missed, which the refusal rule keeps narrow.
 */
export function decideNewQueryParam<D extends GateDecision>(
    decision: D,
    steps: GateStep[],
    opts: {
        diff: readonly IntendedChangeDiffFile[];
        /** The changed files the probed route is declared in, as for decideIntendedChange. */
        reachableFiles: readonly string[];
        /** The probe's request path, with its query. */
        request?: string;
        /** The PR's description and title: untrusted, only ever a further condition. */
        description?: string;
    },
): D {
    if (decision.kind !== 'verdict' || decision.verdict !== 'finding' || decision.findingKind !== 'behavior_change' || decision.intendedChange) return decision;
    if (!decision.differingFields.includes('status')) return decision;
    const names = queryParamsOf(opts.request ?? '');
    if (!names.length || !opts.description) return decision;
    const observer = steps.filter((s) => s.executor === 'observer' && s.transport === 'ok' && s.vmHealth === 'ok' && !s.timedOut);
    const base = observer.filter((s) => s.side === 'base');
    const pr = observer.filter((s) => s.side === 'pr');
    if (!base.length || !pr.length) return decision;
    if (!base.every((s) => is2xx(s.fields.status)) || !pr.every((s) => isValidationRefusal(s.fields.status))) return decision;
    const reachable = new Set(opts.reachableFiles);
    const files = opts.diff.filter((f) => reachable.has(f.path));
    for (const name of names) {
        if (!new RegExp(`[?&]${escapeRegExp(name)}=`).test(opts.description)) continue;
        const at = introducedQueryRead(name, files);
        if (!at) continue;
        const mainSays = base[0].fields.status!;
        const prSays = pr[0].fields.status!;
        return {
            ...decision,
            reason: `main ignores the query parameter "${name}" and the PR, which reads it at ${at.file}:${at.line} and describes it, refuses this value (${prSays}): new behavior, not a regression`,
            intendedChange: [{ field: 'status', base: mainSays, pr: prSays, ...at }],
        } as D;
    }
    return decision;
}

/** The status codes and quoted names a description states: a number as a whole token, a key in backticks, a message in quotes. */
// A sentence may end on the status (`answering 400.`); `400.5` or `v400.x` is not the status.
const namesStatus = (description: string, status: string) => new RegExp(`(?<![\\w.])${escapeRegExp(status)}(?!\\w|\\.\\w)`).test(description);
const backticked = (description: string) => new Set([...description.matchAll(/`([^`\n]{1,64})`/g)].map((m) => m[1].trim()));
const quotes = (description: string, literal: string) => ['"', "'", '`', '“'].some((q) => description.includes(`${q}${literal}${q === '“' ? '”' : q}`));
const namesWord = (description: string, word: string) => new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(word)}(?![A-Za-z0-9_])`, 'i').test(description);

const is4xx = (status: string | undefined) => status !== undefined && /^4\d\d$/.test(status);
const healthyObserver = (steps: readonly GateStep[]) => steps.filter((s) => s.executor === 'observer' && s.transport === 'ok' && s.vmHealth === 'ok' && !s.timedOut);
/** `json.key` one level deep: the key; anything else (the status, a nested path, a non-JSON field) undefined. */
const topKeyOf = (field: string) => (/^json\.[A-Za-z_$][A-Za-z0-9_$-]*$/.test(field) ? field.slice('json.'.length) : undefined);

/**
 * A refusal the PR adds and describes is the change it means, not a
 * regression (calibration: a stock limit a PR adds answers 409 where main,
 * which lacks the item the PR added, answered 400). A `behavior_change`
 * finding whose status differs is marked the PR's intended change only when
 * all of these hold, and is otherwise returned unchanged:
 *
 * - every healthy base round answered a 4xx and every healthy PR round the
 *   same 4xx: main already refused this request, the PR refuses it another
 *   way (a request main served and the PR refuses stays a regression);
 * - one added row of a file the probed route is declared in holds that
 *   status as a token, names in key position every other field that differs
 *   (one level, `error`, `available`) and holds the PR's string value of
 *   each of them whole: the diff spells this very answer;
 * - the description or title names the status as a token, with a differing
 *   key in backticks or the PR's message in quotes.
 *
 * The status alone is never explained by the diff (top of this file): here the
 * description states it and the diff spells the whole answer.
 */
export function decideDescribedRefusal<D extends GateDecision>(
    decision: D,
    steps: GateStep[],
    opts: { diff: readonly IntendedChangeDiffFile[]; reachableFiles: readonly string[]; description?: string },
): D {
    if (decision.kind !== 'verdict' || decision.verdict !== 'finding' || decision.findingKind !== 'behavior_change' || decision.intendedChange) return decision;
    const description = opts.description;
    if (!description || !decision.differingFields.includes('status')) return decision;
    const observer = healthyObserver(steps);
    const base = observer.filter((s) => s.side === 'base').sort((a, b) => a.round - b.round);
    const pr = observer.filter((s) => s.side === 'pr').sort((a, b) => a.round - b.round);
    if (!base.length || !pr.length) return decision;
    const status = pr[0].fields.status;
    if (!is4xx(status) || !pr.every((s) => s.fields.status === status) || !base.every((s) => is4xx(s.fields.status))) return decision;
    if (!namesStatus(description, status!)) return decision;
    const fields = decision.differingFields.filter((f) => f !== 'status');
    const keys = fields.map(topKeyOf);
    if (keys.some((k) => k === undefined)) return decision;
    const literals = fields.map((f) => stringLiteralOf(pr[0].fields[f] ?? '')).filter((l): l is string => l !== undefined);
    const named = backticked(description);
    if (!keys.some((k) => named.has(k!)) && !literals.some((l) => quotes(description, l))) return decision;
    const reachable = new Set(opts.reachableFiles);
    const blocks = changeBlocksOf(opts.diff.filter((f) => reachable.has(f.path)), { additions: true });
    for (const b of blocks) {
        const row = b.added.find((a) => holds(a.text, status!) && keys.every((k) => namesKey(a.text, k!)) && literals.every((l) => holdsString(a.text, l)));
        if (!row) continue;
        return {
            ...decision,
            reason: `the PR answers ${status} as ${b.file}:${row.line} adds it and its description states: a described refusal, not a regression`,
            intendedChange: [{ field: 'status', base: base[0].fields.status!, pr: status!, file: b.file, line: row.line }],
        } as D;
    }
    return decision;
}

/** A body field: what a status that changed carries with it (another outcome answers another body). */
const isBodyField = (f: string) => f === 'json' || f === 'lines' || JSON_FIELD.test(f) || f.startsWith('html.') || f.startsWith('body.');

/** `key: value`, `key=value` or `"key": value` in backticks: a key of 3 characters or more and its JSON scalar value. */
function namedKeyValues(description: string): Array<{ key: string; value: string | number | boolean | null }> {
    const out: Array<{ key: string; value: string | number | boolean | null }> = [];
    for (const span of backticked(description)) {
        const m = /^["']?([A-Za-z_][A-Za-z0-9_-]{2,63})["']?\s*[:=]\s*(.+)$/.exec(span);
        if (!m) continue;
        const raw = m[2].trim();
        const json = parsedJson(raw);
        const value = json.ok ? json.value : /^[A-Za-z0-9_.-]{1,64}$/.test(raw) ? raw : undefined;
        if (value === undefined || (value !== null && typeof value === 'object')) continue;
        out.push({ key: m[1], value: value as string | number | boolean | null });
    }
    return out;
}

/** Whether the request carries `key` with exactly `value`: in its JSON body at any depth, or as a query parameter. */
function requestCarries(request: { path?: string; body?: string }, key: string, value: string | number | boolean | null): boolean {
    const at = request.path?.indexOf('?') ?? -1;
    if (at >= 0 && new URLSearchParams(request.path!.slice(at + 1)).getAll(key).includes(String(value))) return true;
    const body = request.body ? parsedJson(request.body) : undefined;
    if (!body?.ok) return false;
    const walk = (v: unknown): boolean => {
        if (Array.isArray(v)) return v.some(walk);
        if (!isObject(v)) return false;
        return Object.entries(v).some(([k, x]) => (k === key && x === value) || walk(x));
    };
    return walk(body.value);
}

const COMPARE = '(?:[<>]=?|[!=]==?)';
const OPERAND = `(?:"([^"\\n]{1,64})"|'([^'\\n]{1,64})'|([A-Za-z0-9_.-]{1,64}))`;
/** The value a row compares `key` against (`quantity < 0`, `0 <= quantity`, `status === "open"`), as written; undefined when it compares none. */
function comparison(key: string): (code: string) => string | undefined {
    const k = `(?<![A-Za-z0-9_$])${escapeRegExp(key)}(?![A-Za-z0-9_$])`;
    const after = new RegExp(`${k}\\s*${COMPARE}\\s*${OPERAND}`);
    const before = new RegExp(`${OPERAND}\\s*${COMPARE}\\s*${k}`);
    return (code) => {
        const m = after.exec(code) ?? before.exec(code);
        return m ? (m[1] ?? m[2] ?? m[3]) : undefined;
    };
}

/**
 * A request main refused and the PR now serves, as the PR's description
 * says, is the change it means, not a regression (kr-shop-billing #2:
 * "take lines with `quantity: 0` instead of answering 400"). It decides from
 * the description and the diff together, never from the intent author's
 * turn, whose request may not be the app's (a body it guessed from the
 * prose). A `behavior_change` finding is marked the PR's intended change
 * only when all of these hold, and is otherwise returned unchanged:
 *
 * - every healthy base round answered the same 4xx and every healthy PR round
 *   the same 2xx, and every other differing field is the body that outcome
 *   carries (the PR answers another outcome, whose body says nothing next to
 *   main's error);
 * - the description names main's status as a token, and names in backticks a
 *   `key: value` (3 characters or more for the key) the probe's request
 *   carries with that very value, in its JSON body or its query;
 * - one change block of the diff (a test or a document explains nothing)
 *   removes a row that compares the key against another value and adds a row
 *   that compares it against that very value (`quantity < 1` becomes
 *   `quantity < 0`): the diff moves the check on that key to that value.
 *
 * A request served that the description does not name, another value of the
 * key, a status other than the one main answered, a 5xx or a diff that does
 * not touch the key keeps the finding. The rows may be in any file of the
 * diff, as for `decideDescribedAdditions`: the check often lives in a module
 * the route only calls, and here the description names the request.
 */
export function decideDescribedAcceptance<D extends GateDecision>(
    decision: D,
    steps: GateStep[],
    opts: { diff: readonly IntendedChangeDiffFile[]; description?: string; request: { path?: string; body?: string } },
): D {
    if (decision.kind !== 'verdict' || decision.verdict !== 'finding' || decision.findingKind !== 'behavior_change' || decision.intendedChange) return decision;
    const description = opts.description;
    const differing = decision.differingFields;
    if (!description || !differing.includes('status') || !differing.every((f) => f === 'status' || isBodyField(f))) return decision;
    const observer = healthyObserver(steps);
    const base = observer.filter((s) => s.side === 'base').sort((a, b) => a.round - b.round);
    const pr = observer.filter((s) => s.side === 'pr').sort((a, b) => a.round - b.round);
    if (!base.length || !pr.length) return decision;
    const mainSays = base[0].fields.status;
    const prSays = pr[0].fields.status;
    if (!is4xx(mainSays) || !base.every((s) => s.fields.status === mainSays)) return decision;
    if (!is2xx(prSays) || !pr.every((s) => s.fields.status === prSays)) return decision;
    if (!namesStatus(description, mainSays!)) return decision;
    const named = namedKeyValues(description).filter((kv) => requestCarries(opts.request, kv.key, kv.value));
    if (!named.length) return decision;
    const blocks = changeBlocksOf(opts.diff);
    for (const { key, value } of named) {
        const literal = typeof value === 'string' ? value : JSON.stringify(value);
        const compares = comparison(key);
        for (const b of blocks) {
            if (!b.removed.some((r) => compares(r) !== undefined) || b.removed.some((r) => compares(r) === literal)) continue;
            const row = b.added.find((a) => compares(a.text) === literal);
            if (!row) continue;
            return {
                ...decision,
                reason: `main refused this request (${mainSays}) and the PR serves it (${prSays}), as its description states for \`${key}: ${literal}\` and ${b.file}:${row.line} changes the check: a described acceptance, not a regression`,
                intendedChange: [{ field: 'status', base: mainSays!, pr: prSays!, file: b.file, line: row.line }],
            } as D;
        }
    }
    return decision;
}

type PathSegment = string | number;
/** A leaf path (`[3]`, `items[0].stock`) as segments; undefined for a quoted key. */
function segmentsOfLeaf(path: string): PathSegment[] | undefined {
    const out: PathSegment[] = [];
    const re = /\[(\d+)\]|\.?([A-Za-z_$][A-Za-z0-9_$-]*)/gy;
    let m: RegExpExecArray | null;
    let at = 0;
    while (at < path.length && (m = re.exec(path))) {
        out.push(m[1] !== undefined ? Number(m[1]) : m[2]);
        at = re.lastIndex;
    }
    return at === path.length ? out : undefined;
}
const valueAt = (root: unknown, path: readonly PathSegment[]): unknown =>
    path.reduce<unknown>((v, s) => (v !== null && typeof v === 'object' ? (v as Record<string | number, unknown>)[s] : undefined), root);
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
/** An element's string values specific enough to name it (`webcam`): 3 characters or more, with a letter. */
const namingValues = (element: Record<string, unknown>) => Object.values(element).filter((v): v is string => typeof v === 'string' && v.trim().length >= 3 && /\p{L}/u.test(v));

/**
 * An answer that only gains what the PR adds and describes is the change it
 * means, not a regression (calibration: a catalog whose items gain `stock`
 * and that gains two items). A `behavior_change` finding is marked the PR's
 * intended change only when all of these hold, and is otherwise returned
 * unchanged:
 *
 * - the status is the same and every differing field is a JSON object or list
 *   on both sides whose every differing leaf is added: nothing main answered
 *   changes, moves or goes away, so no caller of main loses anything;
 * - an added key: the description names it in backticks and an added row of
 *   the diff names it in key position (`explainAddedKey`), the row that also
 *   holds a value of the same element when there is one;
 * - an added element of a list: each of its keys is a key main's elements of
 *   that list have or one the description names in backticks, and one of its
 *   string values is a word of the description that an added row holds whole.
 *
 * The rows may be in any file of the diff but a test or a document: what an
 * answer lists often lives in a data file the route only reads, which the
 * agent's mapping reached (never trusted alone, `decideIntendedChange`); here
 * the description must name every addition too.
 */
export function decideDescribedAdditions<D extends GateDecision>(
    decision: D,
    steps: GateStep[],
    opts: { diff: readonly IntendedChangeDiffFile[]; description?: string },
): D {
    if (decision.kind !== 'verdict' || decision.verdict !== 'finding' || decision.findingKind !== 'behavior_change' || decision.intendedChange) return decision;
    const description = opts.description;
    const differing = decision.differingFields;
    if (!description || !differing.length || !differing.every((f) => f === 'json' || JSON_FIELD.test(f))) return decision;
    const observer = healthyObserver(steps);
    const base = observer.filter((s) => s.side === 'base').sort((a, b) => a.round - b.round)[0];
    const pr = observer.filter((s) => s.side === 'pr').sort((a, b) => a.round - b.round)[0];
    if (!base || !pr) return decision;
    const named = backticked(description);
    const blocks = changeBlocksOf(opts.diff, { additions: true });
    if (!blocks.length) return decision;
    const changes: IntendedChange[] = [];
    for (const field of differing) {
        const b = parsedJson(base.fields[field] ?? '');
        const p = parsedJson(pr.fields[field] ?? '');
        if (!b.ok || !p.ok || b.value === null || p.value === null || typeof b.value !== 'object' || typeof p.value !== 'object') return decision;
        const prefix = field === 'json' ? '' : field.slice('json.'.length);
        const { leaves, truncated } = leafChanges(base.fields[field], pr.fields[field], prefix ? { prefix } : {});
        if (truncated || !leaves.length) return decision;
        const strip = (path: string) => (prefix && path.startsWith(prefix) ? path.slice(prefix.length) : path);
        for (const leaf of leaves) {
            if (leaf.kind !== 'added' || leaf.base !== undefined) return decision;
            const segments = segmentsOfLeaf(strip(leaf.path));
            if (!segments?.length) return decision;
            const last = segments[segments.length - 1];
            const fieldName = leaf.path.startsWith('[') ? `json${leaf.path}` : `json.${leaf.path}`;
            if (typeof last === 'string') {
                if (!named.has(last)) return decision;
                const owner = valueAt(p.value, segments.slice(0, -1));
                const ownValues = isObject(owner) ? namingValues(owner) : [];
                const rows = blocks.flatMap((x) => x.added.map((a) => ({ file: x.file, ...a })));
                const at = explainAddedKey(last, blocks);
                if (!at) return decision;
                const better = rows.find((r) => namesKey(r.text, last) && ownValues.some((v) => holdsString(r.text, v)));
                changes.push({ field: fieldName, base: '', pr: clip(last), ...(better ? { file: better.file, line: better.line } : at) });
                continue;
            }
            const element = valueAt(p.value, segments);
            const siblings = valueAt(b.value, segments.slice(0, -1));
            if (!isObject(element) || !Array.isArray(siblings)) return decision;
            const known = new Set(siblings.filter(isObject).flatMap((e) => Object.keys(e)));
            if (!Object.keys(element).every((k) => known.has(k) || named.has(k))) return decision;
            let found: IntendedChange | undefined;
            for (const v of namingValues(element)) {
                if (!namesWord(description, v)) continue;
                for (const x of blocks) {
                    const row = x.added.find((a) => holdsString(a.text, v));
                    if (row) {
                        found = { field: fieldName, base: '', pr: clip(v), file: x.file, line: row.line };
                        break;
                    }
                }
                if (found) break;
            }
            if (!found) return decision;
            changes.push(found);
        }
    }
    if (!changes.length) return decision;
    const first = changes[0];
    const more = changes.length > 1 ? `, and ${changes.length - 1} more` : '';
    return {
        ...decision,
        reason: `the PR only adds to the answer what its diff adds and its description names ("${first.pr}" at ${first.file}:${first.line}${more}): a described addition, not a regression`,
        intendedChange: changes,
    } as D;
}
