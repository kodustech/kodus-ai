// The deterministic check of a repair, before anything reaches the customer's repository. The model says what broke; this says
// whether its change is one a repair may make. It refuses every way of turning a test green without fixing what it tests.
import { isSecretFile } from '@libs/runtime/planner/repo-reader';

import type { E2eRepairCause } from '../../domain/e2e-repair';

export const REPAIR_LIMITS = { files: 5, changedLines: 150 } as const;

export interface FileChange {
    path: string;
    before: string;
    after: string;
}
export interface RepairQuote {
    path: string;
    quote: string;
}

/** Files a repair never changes: what CI runs, the environment's own recipe, and lockfiles. */
const PROTECTED = /(^|\/)(\.github|\.gitlab|\.circleci|\.kodus|\.husky)\/|(^|\/)(\.gitlab-ci\.ya?ml|azure-pipelines\.ya?ml|bitbucket-pipelines\.ya?ml|Jenkinsfile|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/i;
const TEST_FILE = /(^|\/)(cypress|e2e|playwright|__tests__|__mocks__|tests?|specs?|fixtures)\/|\.(cy|spec|test|e2e)\.[cm]?[jt]sx?$/i;
const RUNNER_CONFIG = /(^|\/)(cypress|playwright|wdio|vitest|jest)[\w.-]*\.(config\.)?([cm]?[jt]s|json)$/i;

/** What makes a test pass without the product working. Read on the lines a repair adds to a test or to the runner's config. */
const MASKS: ReadonlyArray<[RegExp, string]> = [
    [/\.(skip|only|fixme|fail)\s*\(|\bx(it|describe|test|context)\s*\(|\b(pending|skip)\s*\(\s*\)|\bskip\s*:/, 'skips a test'],
    [/\bretr(y|ies)\b/i, 'adds retries'],
    [/\btimeout\w*\b|\w+Timeout\b|\.wait\s*\(\s*[\d_]|\bsleep\s*\(|setTimeout\s*\(/i, 'adds a wait or a timeout'],
    [/\.(intercept|route|stub|mock\w*|fulfill|spyOn)\s*\(|\b(jest|vi)\.\w*mock/i, 'mocks a call'],
    [/uncaught:exception|\bcatch\b|failOnStatusCode|\bforce\s*:\s*true/, 'hides an error'],
    [/\bif\s*\(|\?\?|\|\||&&|\s\?\s|^\s*return\b/, 'makes the test conditional'],
];
const TEST_DECLARATION = /\b(it|test|describe|context|specify)(\.\w+)*\s*\(/;
/** An assertion's kind, without the value it expects: `should('have.text'`, `.toBe(`, `contains(`. */
const ASSERTION = /\.(?:should|and)\s*\(\s*(['"`])[^'"`]*\1|\.(?:should|and)\s*\(|\.(?:not\.)?to[A-Z]\w*\s*\(|\.to(?:\.\w+)+|\bexpect\s*\(|\bassert(?:\.\w+)?\s*\(|\.contains\s*\(|\b(?:find|get)By\w+\s*\(/g;
/** The same, where the parentheses of a call open. */
const ASSERTION_CALL = new RegExp(`(?:${ASSERTION.source})\\(?$`);

const FUNCTION = /=>|\bfunction\b/;

/** One line that holds code. */
interface CodeLine {
    raw: string;
    /** Without comments. */
    text: string;
    /** Without comments, and with every string emptied but the kind a `should('…')` names: what is only quoted asserts nothing. */
    code: string;
    /** How many blocks are open where it starts. */
    depth: number;
    /** Whether it starts between the parentheses of an assertion, as when a long call takes several lines. */
    inAssertion: boolean;
}

/** The words a regular expression may follow; after any other word a `/` divides. */
const BEFORE_REGEX = new Set(['return', 'typeof', 'case', 'in', 'of', 'do', 'else', 'await', 'yield', 'void', 'delete']);
/** The words whose parentheses a statement follows, so a regular expression may. */
const CONTROL = new Set(['if', 'while', 'for', 'with']);
/** Where the regular expression that opens at `at` ends; `closed` is false when its line does first, so the `/` divides. */
function regexEnd(source: string, at: number): { end: number; closed: boolean } {
    let inClass = false;
    let i = at + 1;
    for (; i < source.length && source[i] !== '\n'; i++) {
        const c = source[i];
        if (c === '\\' && source[i + 1] !== '\n') i++;
        else if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) {
            for (i++; /[a-z]/.test(source[i] ?? ''); i++);
            return { end: i, closed: true };
        }
    }
    return { end: i, closed: false };
}

/** What the code read so far says about what comes next, kept as it goes by: looking back at each step reads a line again. */
class Context {
    /** Whether a `/` would open a regular expression. */
    regexMayOpen = true;
    /** Whether a string would name an assertion: `should('…')`. */
    namesAssertion = false;
    /** How many assertion calls are open. */
    assertions = 0;
    private word = '';
    private inWord = false;
    private last = '';
    /** The names and dots that lead here: `cy.get`, `.to.equal`. */
    private chain = '';
    private readonly parens: Array<{ control: boolean; assertion: boolean }> = [];

    /** One character of code. */
    code(c: string): void {
        if (/\s/.test(c)) {
            this.inWord = false;
            return;
        }
        this.namesAssertion = false;
        if (/[\w$]/.test(c)) {
            if (!this.inWord && this.last !== '.') this.chain = '';
            // A property is no keyword: `x.of / 2`.
            this.word = this.inWord ? this.word + c : this.last === '.' ? `.${c}` : c;
            this.inWord = true;
            this.chain += c;
            this.regexMayOpen = BEFORE_REGEX.has(this.word);
        } else {
            this.regexMayOpen = c !== ']' && c !== '.';
            if (c === '(') {
                const assertion = ASSERTION_CALL.test(`${this.chain}(`);
                this.parens.push({ control: CONTROL.has(this.word), assertion });
                if (assertion) this.assertions++;
                this.namesAssertion = /\.(should|and)$/.test(this.chain);
            } else if (c === ')') {
                const open = this.parens.pop();
                if (open?.assertion) this.assertions--;
                this.regexMayOpen = open?.control ?? false;
            }
            this.chain = c === '.' ? `${this.chain}.` : '';
            this.word = '';
            this.inWord = false;
        }
        this.last = c;
    }
    /** A string, a template or a regular expression ended here. */
    value(): void {
        [this.regexMayOpen, this.namesAssertion, this.word, this.inWord, this.last, this.chain] = [false, false, '', false, '', ''];
    }
}

/**
 * The lines of a JavaScript file that hold code, read character by character: a string continued on the next line is still a
 * string, what a template puts between `${` and `}` is code, and a quote inside a regular expression opens nothing.
 */
function codeLines(source: string): CodeLine[] {
    const out: CodeLine[] = [];
    let [raw, text, code] = ['', '', ''];
    let [depth, from] = [0, 0];
    let block = false;
    /** The open quote, and whether what it holds names an assertion. */
    let quote: { mark: string; kept: boolean } | null = null;
    let continued = false;
    const context = new Context();
    let startsInAssertion = false;
    /** Up to where no regular expression closes, so that a line is searched once. */
    let noRegexBefore = 0;
    /** One entry per open template: null while in its text, else the braces open in its interpolation. */
    const templates: Array<{ braces: number | null; kept: boolean }> = [];
    const flush = () => {
        if (text.trim()) out.push({ raw, text, code, depth: from, inAssertion: startsInAssertion });
        [raw, text, code, from] = ['', '', '', depth];
        startsInAssertion = context.assertions > 0;
    };
    /** Takes `n` characters as they are; `inCode` says whether they are code too. */
    const take = (at: number, n: number, inCode: boolean) => {
        const part = source.slice(at, at + n);
        raw += part;
        text += part;
        if (inCode) code += part;
        return at + n;
    };
    for (let i = 0; i < source.length; ) {
        const c = source[i];
        const two = source.slice(i, i + 2);
        const template = templates.at(-1);
        if (c === '\n') {
            // Only an escaped line break continues a string; any other ends it, closed or not.
            if (!continued) quote = null;
            continued = false;
            context.code(c);
            flush();
            i++;
        } else if (block) {
            const ends = two === '*/';
            raw += ends ? two : c;
            i += ends ? 2 : 1;
            if (ends) block = false;
        } else if (quote) {
            if (c === quote.mark) {
                i = take(i, 1, true);
                quote = null;
                context.value();
            } else if (/^\\\r?\n/.test(source.slice(i, i + 3))) {
                continued = true;
                i = take(i, source.indexOf('\n', i) - i, quote.kept);
            } else i = take(i, c === '\\' ? 2 : 1, quote.kept);
        } else if (template && template.braces === null) {
            if (c === '`') {
                i = take(i, 1, true);
                templates.pop();
                context.value();
            } else if (two === '${') {
                i = take(i, 2, true);
                template.braces = 0;
                context.code('{');
            } else i = take(i, c === '\\' && source[i + 1] !== '\n' ? 2 : 1, template.kept);
        } else if (two === '//') {
            const end = source.indexOf('\n', i);
            raw += source.slice(i, end < 0 ? undefined : end);
            i = end < 0 ? source.length : end;
        } else if (two === '/*') {
            block = true;
            raw += two;
            i += 2;
        } else if (c === '"' || c === "'") {
            quote = { mark: c, kept: context.namesAssertion };
            i = take(i, 1, true);
        } else if (c === '`') {
            templates.push({ braces: null, kept: context.namesAssertion });
            i = take(i, 1, true);
        } else {
            if (c === '/' && context.regexMayOpen && i >= noRegexBefore) {
                const { end, closed } = regexEnd(source, i);
                if (closed) {
                    i = take(i, end - i, false);
                    code += '/ /';
                    context.value();
                    continue;
                }
                noRegexBefore = end;
            }
            if (template && c === '}' && template.braces === 0) template.braces = null;
            else if (c === '{' || c === '}') {
                const step = c === '{' ? 1 : -1;
                if (template) template.braces! += step;
                depth += step;
            }
            context.code(c);
            i = take(i, 1, true);
        }
    }
    flush();
    return out;
}

/** What `a` holds and `b` does not, counting repeats. */
function minus<T>(a: readonly T[], b: readonly T[], id: (x: T) => unknown = (x) => x): T[] {
    const left = new Map<unknown, number>();
    for (const x of b) left.set(id(x), (left.get(id(x)) ?? 0) + 1);
    return a.filter((x) => {
        const n = left.get(id(x)) ?? 0;
        if (n) left.set(id(x), n - 1);
        return !n;
    });
}
const asserts = (l: CodeLine) => l.code.search(ASSERTION) >= 0;
const assertionsOf = (lines: readonly CodeLine[]) => [...lines.map((l) => l.code).join('\n').matchAll(ASSERTION)].map((m) => m[0].replace(/\s+/g, ''));
/** Where the assertions a change kept as they were stand: among which tests and functions, in what order, how deep. */
const placesOf = (kept: readonly CodeLine[]) => kept.filter((l) => asserts(l) || TEST_DECLARATION.test(l.code) || FUNCTION.test(l.code)).map((l) => `${l.depth} ${l.raw.trim()}`).join('\n');
const squash = (s: string) => s.replace(/\s+/g, ' ').trim();

export function isTestFile(path: string, specs: readonly string[] = []): boolean {
    return TEST_FILE.test(path) || specs.some((s) => path === s || path.endsWith(`/${s}`));
}

/** Why the repair is refused; empty when it may be proposed. The reasons go back to the model. */
export function checkRepair(input: {
    cause: E2eRepairCause;
    changes: readonly FileChange[];
    evidence: readonly RepairQuote[];
    /** The original text of a quoted file; null when it is not in the repository. */
    original: (path: string) => string | null;
    specs: readonly string[];
}): string[] {
    const { cause, specs } = input;
    const changes = input.changes.filter((c) => c.before !== c.after);
    if (cause === 'unknown') return changes.length ? ['the cause is unknown, so nothing may change: undo every edit'] : [];
    const refused: string[] = [];
    const test = (path: string) => isTestFile(path, specs);

    if (!changes.length) refused.push('no file was changed: edit the files, or finish with cause_type "unknown"');
    if (changes.length > REPAIR_LIMITS.files) refused.push(`a repair changes at most ${REPAIR_LIMITS.files} files, this one changes ${changes.length}`);

    const quoted = input.evidence.filter((e) => squash(e.quote).length >= 8 && squash(input.original(e.path) ?? '').includes(squash(e.quote)));
    if (!quoted.length) refused.push('no evidence was found in the repository: quote the exact lines that prove the cause, with their file');
    // A stale test is a claim about the product, so the product has to say it, not the test.
    else if (cause === 'outdated_test' && !quoted.some((e) => !test(e.path)))
        refused.push('an outdated test needs a quote of the product code that shows the new behaviour is intended');

    let lines = 0;
    for (const c of changes) {
        if (PROTECTED.test(c.path) || isSecretFile(c.path)) refused.push(`${c.path} is not a file a repair may change`);
        const all = [c.before.split('\n'), c.after.split('\n')] as const;
        lines += minus(all[1], all[0]).length + minus(all[0], all[1]).length;
        const isTest = test(c.path);
        if (cause === 'product_bug' && isTest) refused.push(`${c.path} is a test: a product bug is fixed in the product, never in its test`);
        if (cause === 'outdated_test' && !isTest) refused.push(`${c.path} is not a test: an outdated test is fixed only in the test`);
        if (!isTest && !RUNNER_CONFIG.test(c.path)) continue;

        const [before, after] = [codeLines(c.before), codeLines(c.after)];
        const raw = (l: CodeLine) => l.raw;
        const [added, removed] = [minus(after, before, raw), minus(before, after, raw)];
        for (const [pattern, what] of MASKS) if (added.some((l) => pattern.test(l.text))) refused.push(`${c.path}: the change ${what}`);
        if ([...added, ...removed].some((l) => TEST_DECLARATION.test(l.code))) refused.push(`${c.path}: the change adds, removes or renames a test`);
        const lost = minus(assertionsOf(before), assertionsOf(after));
        if (lost.length) refused.push(`${c.path}: the change removes or weakens an assertion (${lost.slice(0, 3).join(', ')})`);
        const inFunction = (lines: readonly CodeLine[]) => lines.filter((l) => asserts(l) && FUNCTION.test(l.code)).length;
        const [gone, came] = [new Set(removed), new Set(added)];
        if (inFunction(added) > inFunction(removed) || placesOf(before.filter((l) => !gone.has(l))) !== placesOf(after.filter((l) => !came.has(l))))
            refused.push(`${c.path}: the change moves an assertion, or puts it in a function that may never run`);
        // Only a test the product outgrew may expect something else.
        if (cause !== 'outdated_test' && (assertionsOf(removed).length || [...added, ...removed].some((l) => l.inAssertion))) refused.push(`${c.path}: the change alters what the test asserts, which only an outdated test may`);
    }
    if (lines > REPAIR_LIMITS.changedLines) refused.push(`a repair changes at most ${REPAIR_LIMITS.changedLines} lines, this one changes ${lines}`);
    return [...new Set(refused)];
}
