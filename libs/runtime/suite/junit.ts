import { createHash } from 'crypto';
import { XMLParser } from 'fast-xml-parser';

import { errorSignature, truncateError } from './error-signature';
import { type SpecResult, specResultOf, type TestAttempt, type TestResult } from './types';

// JUnit XML as Cypress (mocha-junit-reporter) and Playwright write it. The
// engine parses it on the host and stores JSON, never the XML (section 7).

const ARRAYS = new Set(['testsuite', 'testcase', 'failure', 'error', 'skipped', 'flakyFailure', 'flakyError', 'rerunFailure', 'rerunError']);
const MAX_ERROR_CHARS = 4000;

const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    textNodeName: '#text',
    parseAttributeValue: false,
    parseTagValue: false,
    processEntities: true,
    isArray: (name) => ARRAYS.has(name),
});

type Node = Record<string, unknown>;
const asNodes = (v: unknown): Node[] => (Array.isArray(v) ? v.filter((x): x is Node => !!x && typeof x === 'object') : []);
const attr = (n: Node, name: string): string | undefined => (typeof n[`@_${name}`] === 'string' ? (n[`@_${name}`] as string) : undefined);
const ms = (n: Node): number => {
    const t = Number(attr(n, 'time'));
    return Number.isFinite(t) && t > 0 ? Math.round(t * 1000) : 0;
};

// Playwright puts the test title or matcher in message and the assertion in the body.
// Put its identity on line one, before errorSignature drops stack lines and normalizes numbers.
function errorOf(el: unknown): { error: string; ambiguous: boolean } {
    const n: Node = el && typeof el === 'object' ? el as Node : {};
    const message = attr(n, 'message');
    const body = typeof el === 'string' ? el : n['#text'];
    const text = typeof body === 'string' ? body.trim() : '';
    const fallback = truncateError(message || text, MAX_ERROR_CHARS);
    // Other reporters (Cypress) often put the specific assertion in message.
    if (!text.split('\n', 1)[0].includes(' › ')) {
        // A bare matcher message or a retry stack without the reporter header is not a unique assertion.
        return { error: fallback, ambiguous: !!attr(n, 'type')?.startsWith('expect.') };
    }
    const lines = text.split(/\r?\n/).map(line => line.trim());
    const errors = lines.filter(line => /^\w*Error:/.test(line));
    const sources = lines.filter(line => /^>\s*\d+\s*\|/.test(line));
    const locators = lines.filter(line => line.startsWith('Locator:'));
    // Playwright can fold multiple retries or soft assertions into one failure node.
    if (lines.some(line => /^Retry #\d+/.test(line)) || errors.length > 1 ||
        sources.length > 1 || locators.length > 1 || (!sources.length && !locators.length)) {
        return { error: fallback, ambiguous: true };
    }
    const expected = lines.find(line => /^Expected(?:\s|:)/.test(line));
    const source = sources[0]?.replace(/^>\s*\d+\s*\|\s*/, '');
    // The same assertion can occur twice. Anchor its position to the test declaration
    // so moving the entire test does not change its identity.
    const declaration = lines[0].match(/:(\d+):\d+ › /);
    const assertion = sources[0]?.match(/^>\s*(\d+)\s*\|/);
    const caret = lines.find(line => /^\|\s*\^+$/.test(line));
    if (!declaration || !assertion || !caret) return { error: fallback, ambiguous: true };
    const offset = Number(assertion[1]) - Number(declaration[1]);
    const identity = [errors[0], locators[0], expected, source, offset, caret.indexOf('^')].join('\n');
    // Numeric runs in error signatures collapse to <n>. Encode each nibble as a letter
    // so normalization preserves every bit of the 128-bit assertion fingerprint.
    const digest = createHash('sha256').update(identity).digest('hex').slice(0, 32)
        .replace(/[0-9]/g, digit => String.fromCharCode(103 + Number(digit)));
    const summary = errors[0] ?? locators[0] ?? source;
    return { error: truncateError(`[pw:relative:${digest}] ${summary}\n${text}`, MAX_ERROR_CHARS), ambiguous: false };
}

function attemptsOf(c: Node): Omit<TestResult, 'title'> {
    const failed = (key: string) => (Array.isArray(c[key]) ? (c[key] as unknown[]) : []);
    const time = ms(c);
    // Runtime faults and setup errors do not prove an assertion failed.
    const hasError = ['error', 'rerunError', 'flakyError'].some(key => failed(key).length > 0);
    const failures = [...failed('failure'), ...failed('error')];
    const reruns = [...failed('rerunFailure'), ...failed('rerunError')];
    const flaky = [...failed('flakyFailure'), ...failed('flakyError')];
    if (failures.length > 0) {
        const details = [...flaky, ...failures, ...reruns].map(errorOf);
        const attempts: TestAttempt[] = details.map(({ error }) => ({ status: 'failed', ms: time, error }));
        return { attempts, status: 'failed', ...(hasError || details.some(d => d.ambiguous) ? { quarantineIneligible: true } : {}) };
    }
    if (Array.isArray(c.skipped)) return { attempts: [{ status: 'skipped', ms: time }], status: 'skipped' };
    const details = flaky.map(errorOf);
    const attempts: TestAttempt[] = details.map(({ error }) => ({ status: 'failed', ms: 0, error }));
    attempts.push({ status: 'passed', ms: time });
    return { attempts, status: 'passed', ...(hasError || details.some(d => d.ambiguous) ? { quarantineIneligible: true } : {}) };
}

/**
 * The spec file a test belongs to: its own `file`, else the nearest suite's, else the one file the document's top
 * suites name (Cypress 13 puts it only on the empty Root Suite, beside the suite that holds the tests), else the
 * nearest suite name that looks like a file.
 */
function specOf(c: Node, chain: Node[], documentFile?: string): string | undefined {
    const own = attr(c, 'file');
    if (own) return own;
    for (let i = chain.length - 1; i >= 0; i--) {
        const f = attr(chain[i], 'file');
        if (f) return f;
    }
    if (documentFile) return documentFile;
    for (let i = chain.length - 1; i >= 0; i--) {
        const name = attr(chain[i], 'name');
        if (name && /\.[A-Za-z0-9]+$/.test(name)) return name;
    }
    return undefined;
}

function countOf(node: Node, key: string): number | undefined {
    const raw = attr(node, key);
    if (raw === undefined) return undefined;
    if (!/^\d+$/.test(raw)) throw new Error('invalid JUnit count');
    return Number(raw);
}

// A poll can catch a file while the reporter is still writing. Never latch a passing prefix.
// Nested suites can report local or aggregate counts. Only a deficit proves rows are missing.
/** `unlisted`: skipped tests a header counts and no row lists. The count returned leaves them out, so it compares with the rows. */
function checkCounts(node: Node, tests: number, failed: number, unlisted: number): number | undefined {
    const declared = countOf(node, 'tests');
    const missing = Math.max(0, (declared ?? 0) - tests);
    if (missing > unlisted || (countOf(node, 'failures') ?? 0) + (countOf(node, 'errors') ?? 0) > failed) throw new Error('incomplete JUnit report');
    return declared === undefined ? undefined : declared - missing;
}

/** A header that counts a failure no row lists: the report is wrong or cut short, whatever else it says. */
const countsFailure = (node: Node): boolean => (countOf(node, 'failures') ?? 0) + (countOf(node, 'errors') ?? 0) > 0;
const hasRows = (suite: Node): boolean => asNodes(suite.testcase).length > 0 || asNodes(suite.testsuite).some(hasRows);
const skippedRows = (suite: Node): number =>
    asNodes(suite.testcase).filter((c) => Array.isArray(c.skipped)).length + asNodes(suite.testsuite).reduce((n, s) => n + skippedRows(s), 0);

export function parseJUnit(xml: string, options: { strict?: boolean } = {}): SpecResult[] {
    let doc: Node;
    try {
        doc = parser.parse(xml, true) as Node;
    } catch {
        throw new Error('not a JUnit report: the text is not XML');
    }
    const root = doc?.testsuites ?? doc?.testsuite;
    if (!root || typeof root !== 'object') throw new Error('not a JUnit report: no testsuites or testsuite element');
    const roots: Node[] = doc.testsuites ? asNodes([doc.testsuites]).flatMap((t) => asNodes(t.testsuite)) : asNodes(doc.testsuite);

    // One file named by the top suites is the document's spec (Cypress writes one JUnit file per spec); more than one names none.
    const topFiles = new Set(roots.map((r) => attr(r, 'file')).filter((f): f is string => !!f));
    const documentFile = topFiles.size === 1 ? [...topFiles][0] : undefined;

    // mocha-junit-reporter (Cypress) counts a pending test in `tests` and `skipped` and writes no row for it, and only the
    // document says `skipped`: those rows are not missing. A prefix of a report still is, as its header is never written first.
    const unlistedIn = (node: Node, rows: number) => Math.max(0, (countOf(node, 'skipped') ?? 0) - rows);
    const unlisted = options.strict && doc.testsuites ? unlistedIn(doc.testsuites as Node, roots.reduce((n, s) => n + skippedRows(s), 0)) : 0;

    const bySpec = new Map<string, TestResult[]>();
    let total = 0;
    let failed = 0;
    const visit = (suite: Node, chain: Node[]): boolean => {
        const before = total;
        const failedBefore = failed;
        const here = [...chain, suite];
        for (const c of asNodes(suite.testcase)) {
            const spec = specOf(c, here, documentFile) ?? '(unknown spec)';
            const result = attemptsOf(c);
            total++;
            // Some reporters include a recovered attempt in the header. Each case can explain at most
            // one failure there, even if it retried several times. Its final status still drives the verdict.
            if (result.attempts.some(attempt => attempt.status === 'failed')) failed++;
            const tests = bySpec.get(spec) ?? [];
            tests.push({ title: attr(c, 'name') ?? '', ...result });
            bySpec.set(spec, tests);
        }
        // Either an aggregate count covers this subtree, or every suite accounts for its own cases.
        const local = total - before;
        let childrenCounted = true;
        for (const child of asNodes(suite.testsuite)) {
            if (!visit(child, here)) childrenCounted = false;
        }
        if (!options.strict) return true;
        const declared = checkCounts(suite, total - before, failed - failedBefore, Math.max(unlisted, unlistedIn(suite, skippedRows(suite))));
        return declared === total - before || (childrenCounted && (declared === local || (declared === undefined && local === 0)));
    };
    // Every test pending: no row at all, and the header says so. The spec ran and is skipped, not unread.
    const header = doc.testsuites as Node | undefined;
    if (header && documentFile && Number(attr(header, 'skipped')) > 0 && attr(header, 'tests') === attr(header, 'skipped') && !roots.some(hasRows) && ![header, ...roots].some(countsFailure)) return [specResultOf(documentFile, [], errorSignature)];
    let counted = true;
    for (const s of roots) {
        if (!visit(s, [])) counted = false;
    }
    if (options.strict) {
        const declared = doc.testsuites ? checkCounts(doc.testsuites as Node, total, failed, unlisted) : undefined;
        if (!total || (declared !== undefined ? declared !== total : !counted)) throw new Error('missing or inconsistent JUnit test count');
    }
    return [...bySpec].map(([spec, tests]) => specResultOf(spec, tests, errorSignature));
}
