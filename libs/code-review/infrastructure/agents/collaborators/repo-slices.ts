import { RemoteCommands } from '@libs/code-review/infrastructure/adapters/services/collectCrossFileContexts.service';
import { shSingleQuote } from '@libs/code-review/infrastructure/adapters/services/shell-quote';

/**
 * Deterministic repository-slice primitives for the Kody Rules path: "which
 * symbols did this hunk change", "where else does this symbol appear" and
 * "read a window around a line".
 */

export const MAX_CALLGRAPH_CHARS = 6000;
const MAX_CHANGED_FILES = 15;
const MAX_FUNCTIONS_PER_FILE = 15;
export const MAX_CALLERS_PER_FUNCTION = 4;

const NOISE_NAMES = new Set([
    'if',
    'for',
    'while',
    'return',
    'new',
    'var',
    'let',
    'const',
    'get',
    'set',
    'run',
    'main',
    'init',
    'test',
    'string',
    'bool',
    'int',
    'uint',
    'error',
    'nil',
    'null',
    'void',
    'self',
    'this',
    'super',
    'type',
    'interface',
    'struct',
    'enum',
    'module',
    'package',
    'import',
    'from',
    'with',
    'True',
    'False',
    'action',
    'create',
    'delete',
    'update',
    'read',
    'write',
    'close',
    'open',
    'start',
    'stop',
    'send',
    'handle',
    'process',
    'execute',
    'apply',
    'call',
    'toString',
    'equals',
    'hashCode',
    'valueOf',
    'authenticate',
    'configure',
    'validate',
    'render',
    'display',
    'show',
    'hide',
]);

const NAME_PATTERNS: RegExp[] = [
    /func\s*\([^)]+\)\s+(\w+)\s*\(/,
    /(?:def |func |fn |function |class )\s*(\w+)/,
    /(?:public|private|protected)\s+(?:static\s+)?(?:abstract\s+)?(?:async\s+)?(?:override\s+)?[\w<>[\]]+\s+(\w+)\s*\(/,
    /export\s+(?:default\s+)?(?:function|class|const)\s+(\w+)/,
];

/**
 * Start-of-definition keywords, across languages.
 *
 * `fun ` (Kotlin) was missing while `.kt` sat in the retriever's list of
 * recognised extensions — so a Kotlin file was promised an enclosing scope and
 * handed an arbitrary offset instead. Anything added here must be a keyword
 * that STARTS a definition in some language; a return type (`int `, `void `)
 * cannot go in without matching ordinary statements too.
 */
export const DEFINITION_PATTERN =
    /^\s*(def |func |fun |fn |function |sub |class |public |private |protected |internal |interface |abstract |override |export (function|class|const))/;

const IDENT = '[A-Za-z_$][\\w$]*';
const TYPE_PARAMS = '(?:<[^>]*>\\s*)?';
// What follows `=` in a binding that holds a function: an arrow, a function
// expression, an arrow inside a wrapper (`useCallback(async (v) =>`,
// `memo((props) =>`), or a parameter list that continues on the next line.
const FUNCTION_VALUE = `(?:${IDENT}(?:\\.${IDENT})*${TYPE_PARAMS}\\(\\s*)?(?:async\\s+)?(?:function\\b|${TYPE_PARAMS}\\([^)]*\\)\\s*(?::[^=]+)?=>|${IDENT}\\s*=>|${TYPE_PARAMS}\\(\\s*$)`;

/**
 * Definitions named by their own shape, each anchored at the start of the line
 * and capturing the name it defines. The keyword gate above misses all of
 * them: an async or default-exported function, a function bound to a const,
 * TS interfaces, types and enums, Rust `pub fn`, Kotlin `fun`, Python
 * `async def`, and methods declared with no keyword. A hunk adding one of these
 * named nothing, so a `symbol-references` rule never got its lookup.
 */
const DEFINED_NAME_PATTERNS: RegExp[] = [
    new RegExp(
        `^\\s*(?:export\\s+)?(?:default\\s+)?(?:declare\\s+)?(?:async\\s+)?function\\s*\\*?\\s*(${IDENT})\\s*[<(]`,
    ),
    new RegExp(
        `^\\s*(?:export\\s+)?(?:const|let|var)\\s+(${IDENT})\\s*(?::[^=]+)?=\\s*${FUNCTION_VALUE}`,
    ),
    new RegExp(`^\\s*export\\s+(?:const|let|var)\\s+(${IDENT})`),
    new RegExp(
        `^\\s*(?:export\\s+)?(?:default\\s+)?(?:declare\\s+)?(?:(?:public|private|protected|internal|abstract|final|sealed|open|data|inner|static|partial|enum|annotation|value)\\s+)*(?:class|interface|enum|object|record|struct|trait)\\s+(${IDENT})`,
    ),
    new RegExp(
        `^\\s*(?:export\\s+)?(?:declare\\s+)?type\\s+(${IDENT})\\s*${TYPE_PARAMS}=`,
    ),
    /^\s*type\s+([A-Za-z_]\w*)\s+(?:struct|interface)\b/,
    /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+"[^"]*"\s+)?fn\s+([A-Za-z_]\w*)/,
    /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|union)\s+([A-Za-z_]\w*)/,
    /^\s*(?:(?:public|private|protected|internal|override|open|suspend|inline|operator|infix|tailrec|abstract|final|actual|expect)\s+)*fun\s+(?:<[^>]*>\s*)?(?:[\w.]+\.)?([A-Za-z_]\w*)\s*\(/,
    /^\s*(?:async\s+)?def\s+(?:self\.)?([A-Za-z_]\w*)/,
    // A class member with no keyword: `async charge(a: number): Promise<void> {`.
    // The argument list holds no parentheses, so a call taking a callback
    // (`describe("x", function () {`) is not read as one.
    new RegExp(
        `^\\s+(?:(?:static|async|get|set|readonly|override|abstract)\\s+)*\\*?(${IDENT})\\s*${TYPE_PARAMS}\\([^()]*\\)\\s*(?::\\s*[^{=;]+)?\\{\\s*$`,
    ),
    // A typed method with no modifier (Java, C#, C++): `void recalc(Invoice i) {`.
    /^\s*(?:[\w<>[\],.?]+\s+)+([A-Za-z_$][\w$]*)\s*\([^()]*\)\s*(?:throws\s+[\w.,\s]+)?\{\s*$/,
    // A C# property: `public decimal Total { get; set; }`.
    /^\s*(?:(?:public|private|protected|internal|static|virtual|override|abstract|sealed|readonly|required|new)\s+)+[\w<>[\],.?]+\s+([A-Za-z_]\w*)\s*\{\s*(?:get|set|init)\b/,
];

/** Words the shapes above can capture that never name a definition. */
const NOT_A_DEFINED_NAME = new Set([
    'if',
    'for',
    'while',
    'switch',
    'catch',
    'with',
    'return',
    'else',
    'do',
    'try',
    'await',
    'new',
    'typeof',
    'delete',
    'void',
    'throw',
    'yield',
    'super',
    'this',
    'function',
    'constructor',
    // Block keywords of other languages, shaped like `name (args) {`.
    'foreach',
    'synchronized',
    'elseif',
    'using',
    'lock',
    'fixed',
    'checked',
    'unchecked',
    'constexpr',
    'when',
    'unless',
    'until',
]);

/** A statement that starts like a typed declaration but is not one. */
const STATEMENT_START = /^\s*(?:new|return|throw|else|case|await|yield)\b/;

/**
 * The name `line` defines, or '' when it defines nothing nameable. The shapes
 * that name themselves come first; the older patterns then run only behind
 * `DEFINITION_PATTERN` unless the caller says the line is already known to sit
 * on a definition (a hunk header's enclosing-function context).
 */
function definedNameOf(line: string, gated: boolean): string {
    if (!STATEMENT_START.test(line)) {
        for (const pattern of DEFINED_NAME_PATTERNS) {
            const name = pattern.exec(line)?.[1];
            if (name && !NOT_A_DEFINED_NAME.has(name)) return name;
        }
    }
    if (gated && !DEFINITION_PATTERN.test(line)) return '';
    for (const pattern of NAME_PATTERNS) {
        const name = pattern.exec(line)?.[1];
        if (name) return name;
    }
    return '';
}

export function extractContentWindow(
    content: string,
    centerLine: number,
    radius: number,
): string {
    if (!content) return '';
    const lines = content.split('\n');
    const start = Math.max(1, centerLine - radius);
    const end = Math.min(lines.length, centerLine + radius);
    return lines
        .slice(start - 1, end)
        .map((line, idx) => `${start + idx}: ${line}`)
        .join('\n');
}

export async function readSnippetWindow(
    remoteCommands: RemoteCommands,
    filePath: string,
    centerLine: number,
    radius: number,
): Promise<string> {
    const start = Math.max(1, centerLine - radius);
    const end = Math.max(start, centerLine + radius);
    try {
        const content = await remoteCommands.read(filePath, start, end);
        return content?.trim() ? content : '';
    } catch {
        return '';
    }
}

function getExtension(filePath: string): string {
    const dot = filePath.lastIndexOf('.');
    return dot >= 0 ? filePath.substring(dot) : '';
}

export function getModifiedRanges(patch?: string): Array<[number, number]> {
    if (!patch) return [];

    const ranges: Array<[number, number]> = [];
    for (const line of patch.split('\n')) {
        const match = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
        if (!match) continue;

        const start = parseInt(match[1], 10);
        const count = match[2] ? parseInt(match[2], 10) : 1;
        ranges.push([start, start + count - 1]);
    }

    return ranges;
}

function isInModifiedRange(
    lineNum: number,
    ranges: Array<[number, number]>,
): boolean {
    const margin = 5;
    return ranges.some(
        ([start, end]) => lineNum >= start - margin && lineNum <= end + margin,
    );
}

/** A hunk line: `name` is the definition it carries, '' when none. */
interface HunkLine {
    kind: '+' | '-' | ' ';
    /** Indentation width, without the diff marker. */
    indent: number;
    /** The indentation its holder is looked up from (see `depthOf`). */
    depth: number;
    /**
     * Neither opens nor closes a scope: blank, an opening bracket alone (an
     * Allman `{`), a comment or directive, which may sit at column 0 inside a
     * body (`#if DEBUG`, `//`), or a line that goes on with the statement above
     * it (`) -> None:`, `rescue`, a label). A closing brace (`}`) is not bare:
     * it ends what is open at its indentation.
     */
    bare: boolean;
    /** Annotations only (`@Transactional`, `[Required]`, `#[derive(Debug)]`). */
    annotation: boolean;
    /** Starts with a closing bracket. */
    closes: boolean;
    /** New-file line number; a removed line carries its successor's. */
    line: number;
    /**
     * On a removed line, only used to look its neighbours up in the old file:
     * a removed definition is never returned.
     */
    name: string;
}

interface Hunk {
    start: number;
    header: { indent: number; name: string; container: boolean };
    lines: HunkLine[];
}

/** Where a name stands to the change. Lower ranks are searched first. */
const DEFINED_ON_ADDED_LINE = 0;
const HOLDS_A_CHANGED_LINE = 1;
const UNTOUCHED = 2;

const indentOf = (text: string): number =>
    /^[ \t]*/.exec(text)?.[0].length ?? 0;

const BLANK_OR_OPENING_BRACKET = /^\s*(?:[{([;,][\s{}()[\];,]*)?$/;
const COMMENT_OR_DIRECTIVE = /^\s*(?:\/\/|\/\*|\*|#|--|<!--)/;
/**
 * A hunk header naming the container around the hunk (`class Blueprint`,
 * `module Sidekiq`) rather than the function: the git heuristics pick the
 * last column-0 line, so an indented method is left out. Such a header may be
 * displaced by a definition carried from an earlier hunk; a header naming a
 * function is kept.
 */
const CONTAINER_HEADER =
    /\b(?:class|module|namespace|interface|struct|enum|trait|union|object|record|package)\b/;
/**
 * Goes on with the statement above instead of closing it: the rest of a
 * parameter list or array (`)`, `]`), a further clause (`else`, `rescue`,
 * `where`) or a label (`retry:`, `public:`). Python's `try:` opens a block.
 */
const CONTINUES_ABOVE =
    /^\s*(?:[)\]]|(?:else|elsif|elif|except|finally|rescue|ensure|where)\b|(?!try:)[A-Za-z_]\w*:\s*$)/;
const CLOSING_BRACKET_FIRST = /^\s*[)\]}]/;
const CLOSING_BRACKET_ALONE = /^\s*[)\]}][;,]?\s*$/;
const DOC_COMMENT_LINE = /^\s*\*(?:\s|\/|$)/;
const DECORATOR = String.raw`@[A-Za-z_][\w.]*(?:\((?:[^()]|\([^()]*\))*\))?`;
const DECORATOR_GOING_ON = String.raw`@[A-Za-z_][\w.]*\((?:[^()]|\([^()]*\))*\(?`;
const RUST_OR_PHP_ATTRIBUTE = String.raw`#!?\[.*`;
const CSHARP_ATTRIBUTES = String.raw`\[[A-Z][^\]]*\](?:\s*\[[A-Z][^\]]*\])*`;
/**
 * A trimmed line of annotations only: decorators with their arguments, closed
 * (`@Input() @Output()`) or going on below (`@Component({`), Rust and PHP
 * attributes, C# attributes. No two quantifiers can take the same space, so a
 * long line that fails costs one pass.
 */
const ANNOTATION_ONLY = new RegExp(
    String.raw`^(?:${DECORATOR}(?:\s*${DECORATOR})*|${DECORATOR_GOING_ON}|${RUST_OR_PHP_ATTRIBUTE}|${CSHARP_ATTRIBUTES})$`,
);

const isBare = (text: string, name: string): boolean =>
    !name &&
    (BLANK_OR_OPENING_BRACKET.test(text) ||
        COMMENT_OR_DIRECTIVE.test(text) ||
        CONTINUES_ABOVE.test(text));

/**
 * The indentation a line's holder is looked up from. A closing bracket with
 * more after it (`) -> None:`, `}, [deps]);`) ends the opener at its own
 * indentation, which still holds it. A lone closing bracket is left to the
 * scope around it: git often moves one between two definitions. A doc
 * comment's `*` line sits one column past its `/**`.
 */
function depthOf(text: string): number {
    const indent = indentOf(text);
    if (DOC_COMMENT_LINE.test(text)) return Math.max(0, indent - 1);
    if (CLOSING_BRACKET_FIRST.test(text) && !CLOSING_BRACKET_ALONE.test(text)) {
        return indent + 1;
    }
    return indent;
}

const isSearchable = (name: string): boolean =>
    name.length >= 5 &&
    !NOISE_NAMES.has(name) &&
    !NOISE_NAMES.has(name.toLowerCase());

function toHunkLine(
    kind: HunkLine['kind'],
    text: string,
    definedName: string,
    line: number,
): HunkLine {
    return {
        kind,
        indent: indentOf(text),
        depth: depthOf(text),
        bare: isBare(text, definedName),
        annotation: !definedName && ANNOTATION_ONLY.test(text.trim()),
        closes: CLOSING_BRACKET_FIRST.test(text),
        line,
        name: isSearchable(definedName) ? definedName : '',
    };
}

/** One side of the diff, as `holdersOf` reads it. */
interface Side {
    /** The lines still open, by strictly growing indentation. */
    open: HunkLine[];
    /** Indentation of the annotations being read, -1 when none. */
    annotated: number;
    /** The holder found for each changed line among them. */
    pending: string[];
    /**
     * Stack length when the current hunk started: the entries below it were
     * already open at the end of the hunk before, so the change sits in them
     * when it is indented deeper.
     */
    carried: number;
}

const emptySide = (): Side => ({
    open: [],
    annotated: -1,
    pending: [],
    carried: 0,
});

/** What one side has open at the end of a hunk, carried into the next hunk. */
interface FileSides {
    old: Side;
    new: Side;
}

/**
 * The definitions a hunk's changed lines sit in, added definitions included.
 *
 * A line sits in the nearest line above it indented less. When that line names
 * nothing (an `if`, a loop), the search goes on from it, so a sibling closed
 * before it is never taken for the holder. A bare line is never a holder, but
 * a changed one still has one (an edited comment touches its method). Past the
 * hunk's first line, the header holds what is indented deeper than it, and a
 * line at top level sits in nothing.
 *
 * Each side of the diff is read on its own: a removed line among the lines of
 * the old file, an added one among those of the new, so a deleted definition
 * never holds an added line. A changed annotation belongs to the definition
 * right below it; when its block ends on anything else, each of its lines
 * keeps the holder found for it.
 *
 * The open stack carries over from one hunk of a file to the next: a `def` or
 * `func` line above the hunk still holds the change when the change is
 * indented deeper, unless the hunk itself closed it. A definition carried
 * that way is only used when the hunk has no nearer one of its own. A hunk
 * header naming a function keeps priority (it comes from the hunk's own
 * context); a header naming a container like `class Blueprint` is too coarse
 * for an indented change and yields to the carried definition.
 *
 * One pass: a lookup walks one entry per indentation level, never the hunk. A
 * hunk is repository text of any size.
 */
function holdersOf(hunk: Hunk, sides: FileSides): Set<string> {
    const holders = new Set<string>();
    const add = (name: string) => {
        if (name) holders.add(name);
    };
    const settle = (side: Side, owner: string) => {
        for (const holder of side.pending) add(owner || holder);
        side.pending = [];
        side.annotated = -1;
    };
    const visit = (side: Side, line: HunkLine, changed: boolean) => {
        if (side.annotated >= 0 && !continuesAnnotation(line, side.annotated)) {
            settle(side, line.indent === side.annotated ? line.name : '');
        }
        if (side.annotated < 0 && line.annotation) {
            side.annotated = line.indent;
        }
        if (changed) {
            const holder = holderAt(
                side.open,
                line.depth,
                hunk.header,
                side.carried,
            );
            if (side.annotated >= 0) side.pending.push(holder);
            else add(holder);
        }
        if (line.bare) return;
        const { open } = side;
        while (open.length && open[open.length - 1].indent >= line.indent) {
            open.pop();
        }
        open.push(line);
    };

    const oldSide = sides.old;
    const newSide = sides.new;
    // A closing bracket left in the stack by the previous hunk ended the
    // scope above it; it holds nothing in this hunk and would only narrow
    // the header fallback. Drop it at the boundary, then mark what still
    // stands as carried.
    oldSide.open = oldSide.open.filter((line) => !line.closes);
    newSide.open = newSide.open.filter((line) => !line.closes);
    oldSide.carried = oldSide.open.length;
    newSide.carried = newSide.open.length;
    for (const line of hunk.lines) {
        if (line.kind !== '+') visit(oldSide, line, line.kind === '-');
        if (line.kind !== '-') visit(newSide, line, line.kind === '+');
    }
    settle(oldSide, '');
    settle(newSide, '');
    return holders;
}

/** Still among annotations at `indent`: their arguments, another, a closer. */
const continuesAnnotation = (line: HunkLine, indent: number): boolean =>
    line.bare ||
    line.indent > indent ||
    (line.indent === indent && (line.annotation || line.closes));

function holderAt(
    open: HunkLine[],
    depth: number,
    header: Hunk['header'],
    carried = open.length,
): string {
    let limit = depth;
    let fromEarlier = '';
    let earlierIndent = -1;
    for (let i = open.length - 1; i >= 0; i--) {
        const enclosing = open[i];
        if (enclosing.indent >= limit) continue;
        if (enclosing.name) {
            if (i >= carried) return enclosing.name;
            fromEarlier = enclosing.name;
            earlierIndent = enclosing.indent;
            break;
        }
        limit = enclosing.indent;
    }
    const inHeader = header.name && header.indent < limit ? header.name : '';
    if (fromEarlier && inHeader) {
        // A header that names a function describes the hunk's own context, so
        // it keeps priority. A header naming a container (class, module) is
        // too coarse for an indented change: a carried definition indented
        // deeper is the nearer one.
        if (header.container && earlierIndent > header.indent) {
            return fromEarlier;
        }
        return inHeader;
    }
    return fromEarlier || inHeader;
}

function readHunks(
    patch: string,
    modifiedRanges: Array<[number, number]>,
): Hunk[] {
    const hunks: Hunk[] = [];
    let hunk: Hunk | null = null;
    let currentLine = 0;

    for (const rawLine of patch.split('\n')) {
        const hunkMatch = rawLine.match(
            /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@(.*)/,
        );
        if (hunkMatch) {
            currentLine = parseInt(hunkMatch[1], 10) - 1;
            const hunkContext = hunkMatch[3] || '';
            const headerName = hunkContext.trim()
                ? definedNameOf(hunkContext, false)
                : '';
            hunk = {
                start: currentLine + 1,
                header: {
                    indent: indentOf(hunkContext.replace(/^ /, '')),
                    name: headerName.length >= 2 ? headerName : '',
                    container: CONTAINER_HEADER.test(hunkContext),
                },
                lines: [],
            };
            hunks.push(hunk);
            continue;
        }
        if (!hunk || rawLine.startsWith('\\')) continue;

        const text = rawLine.substring(1);
        if (rawLine.startsWith('-')) {
            hunk.lines.push(
                toHunkLine(
                    '-',
                    text,
                    definedNameOf(text, true),
                    currentLine + 1,
                ),
            );
            continue;
        }

        currentLine++;
        const added = rawLine.startsWith('+');
        // A context line is named with its leading marker space, as it always
        // was: the set of names found must not move with the ranking.
        const content = added ? rawLine.substring(1) : rawLine;
        const name = isInModifiedRange(currentLine, modifiedRanges)
            ? definedNameOf(content, true)
            : '';
        hunk.lines.push(toHunkLine(added ? '+' : ' ', text, name, currentLine));
    }

    return hunks;
}

/**
 * The definitions a patch names, in the order the change touches them: those
 * defined on an added line (a new or re-signed definition), then those holding
 * a changed line (a body edit, or a definition added inside them), then the
 * untouched neighbours the hunk's context happens to show. Line order inside each rank, files in input order,
 * first occurrence of a name wins.
 *
 * The order is the point: the Kody Rules retriever searches only the first few
 * names, and in line order two unchanged C# properties above a re-signed method
 * took both slots and the method was never searched.
 */
export function extractModifiedFunctionNames(
    changedFiles: Array<{
        filename: string;
        patch?: string;
        patchWithLinesStr?: string;
    }>,
): Array<{ name: string; file: string; line: number }> {
    const results: Array<{ name: string; file: string; line: number }> = [];

    for (const file of changedFiles.slice(0, MAX_CHANGED_FILES)) {
        if (!file.filename) continue;

        const patch = file.patchWithLinesStr || file.patch || '';
        const modifiedRanges = getModifiedRanges(patch);
        if (modifiedRanges.length === 0) continue;

        const ranked: Array<{ name: string; line: number; rank: number }> = [];
        const hunks = readHunks(patch, modifiedRanges);
        const sides: FileSides = { old: emptySide(), new: emptySide() };
        const holders = new Set<string>();
        for (const hunk of hunks) {
            for (const holder of holdersOf(hunk, sides)) holders.add(holder);
        }
        const rankOf = (name: string) =>
            holders.has(name) ? HOLDS_A_CHANGED_LINE : UNTOUCHED;

        for (const hunk of hunks) {
            if (hunk.header.name) {
                ranked.push({
                    name: hunk.header.name,
                    line: hunk.start,
                    rank: rankOf(hunk.header.name),
                });
            }
            for (const line of hunk.lines) {
                if (line.kind === '-' || !line.name) continue;
                ranked.push({
                    name: line.name,
                    line: line.line,
                    rank:
                        line.kind === '+'
                            ? DEFINED_ON_ADDED_LINE
                            : rankOf(line.name),
                });
            }
        }

        ranked.sort((a, b) => a.rank - b.rank || a.line - b.line);
        for (const { name, line } of ranked) {
            results.push({ name, file: file.filename, line });
        }
    }

    const seen = new Set<string>();
    return results.filter((func) => {
        if (seen.has(func.name)) return false;
        seen.add(func.name);
        return true;
    });
}

export async function generateCallGraphGrep(
    remoteCommands: RemoteCommands,
    changedFiles: Array<{
        filename: string;
        patch?: string;
        patchWithLinesStr?: string;
    }>,
): Promise<string> {
    if (!remoteCommands.exec || changedFiles.length === 0) return '';

    const files = changedFiles
        .filter((file) => file.filename)
        .slice(0, MAX_CHANGED_FILES);
    if (files.length === 0) return '';

    const modifiedFunctions: Array<{
        name: string;
        file: string;
        line: number;
        ext: string;
    }> = [];

    for (const file of files) {
        const patch = file.patchWithLinesStr || file.patch || '';
        const modifiedRanges = getModifiedRanges(patch);
        if (modifiedRanges.length === 0) continue;

        const ext = getExtension(file.filename);

        try {
            const { stdout } = await remoteCommands.exec(
                `grep -nE "(^|[[:space:]])(def |func |fn |function |class |public |private |protected |async |export (function|class|const |default function))" ${shSingleQuote(file.filename)} 2>/dev/null | head -${MAX_FUNCTIONS_PER_FILE}`,
            );
            if (!stdout?.trim()) continue;

            for (const rawLine of stdout.trim().split('\n')) {
                const colonIdx = rawLine.indexOf(':');
                if (colonIdx < 0) continue;

                const lineNum = parseInt(rawLine.substring(0, colonIdx), 10);
                if (!isInModifiedRange(lineNum, modifiedRanges)) continue;

                const content = rawLine.substring(colonIdx + 1);
                let name = '';
                for (const pattern of NAME_PATTERNS) {
                    const match = content.match(pattern);
                    if (match?.[1]) {
                        name = match[1];
                        break;
                    }
                }

                if (
                    !name ||
                    name.length < 5 ||
                    NOISE_NAMES.has(name) ||
                    NOISE_NAMES.has(name.toLowerCase())
                ) {
                    continue;
                }

                modifiedFunctions.push({
                    name,
                    file: file.filename,
                    line: lineNum,
                    ext,
                });
            }
        } catch {
            continue;
        }
    }

    if (modifiedFunctions.length === 0) return '';

    const seen = new Set<string>();
    const uniqueFunctions = modifiedFunctions.filter((func) => {
        if (seen.has(func.name)) return false;
        seen.add(func.name);
        return true;
    });

    const entries: string[] = [];

    for (const func of uniqueFunctions) {
        const shortFile = func.file.split('/').slice(-2).join('/');
        const globExt = func.ext ? `--glob '*${func.ext}'` : '';

        const callers: string[] = [];
        try {
            const { stdout } = await remoteCommands.exec(
                `rg -n ${shSingleQuote(`${func.name}\\(`)} ${globExt} --glob '!*test*' --glob '!*Test*' --glob '!*spec*' --glob '!*Spec*' --glob '!*_test*' --glob '!*__tests__*' --glob '!*mock*' --glob '!*Mock*' --glob '!*.min.*' --glob '!vendor/*' . 2>/dev/null | grep -v ${shSingleQuote(func.file)} | grep -v "^Binary" | head -8`,
            );

            if (stdout?.trim()) {
                for (const callerLine of stdout.trim().split('\n')) {
                    const clean = callerLine.replace(/^\.\//, '');
                    const parts = clean.split(':');
                    if (parts.length < 3) continue;

                    const callerContent = parts.slice(2).join(':').trim();
                    if (DEFINITION_PATTERN.test(callerContent)) continue;

                    const callerFile = parts[0].split('/').slice(-2).join('/');
                    const callerLineNum = parts[1];
                    const trimmedContent = callerContent.substring(0, 80);

                    callers.push(
                        `  ← ${callerFile}:${callerLineNum}  ${trimmedContent}`,
                    );
                    if (callers.length >= MAX_CALLERS_PER_FUNCTION) break;
                }
            }
        } catch {
            // best effort
        }

        if (callers.length > 0) {
            entries.push(
                `${func.name} (${shortFile}:${func.line})\n${callers.join('\n')}`,
            );
        }
    }

    if (entries.length === 0) return '';

    let result =
        'Changed functions and their production callers:\n\n' +
        entries.join('\n\n');

    if (result.length > MAX_CALLGRAPH_CHARS) {
        result = result.substring(0, MAX_CALLGRAPH_CHARS) + '\n... (truncated)';
    }

    return result;
}
