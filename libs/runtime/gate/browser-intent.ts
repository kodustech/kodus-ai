import {
    type BrowserIntent,
    type BrowserIntentAssertion,
    browserIntentAssertionText,
    clipped,
    evaluateBrowserIntentAssertion,
} from '@libs/runtime/contracts/browser-intent';
import { KODY_SUMMARY_SOURCE } from '@libs/runtime/contracts/probe-assertions';
import type { Probe } from '@libs/runtime/probe/probe.schema';

import type { FindingKind, GateStep, Verdict } from './gate';
import { prRounds, type StatedIntentResult } from './stated-intent';

// Browser intent checks (docs/runtime/intent-oracle.md "Browser intent
// checks"): what the author's text says a page shows, read on a planned
// browser probe of that page. Pure. A check explains the probe's difference
// from main only when its assertions held on every PR round and every
// differing step is one the sentence covers (`coveredBy`); a failed one is
// recorded beside the planned verdict, which keeps its regression.

type VerdictLike = { verdict: Verdict; reason: string; findingKind?: FindingKind; differingFields?: string[]; intendedChange?: unknown };
type BrowserSpec = Extract<Probe['spec'], { kind: 'browser' }>;

const VALUE_CHARS = 200;
const cut = (s: string) => (s.length > VALUE_CHARS ? `${s.slice(0, VALUE_CHARS - 1)}…` : s);

/** A page path as the checks compare it: the path alone, query and trailing slash aside. */
const pagePath = (path: string) => {
    const p = path.split(/[?#]/)[0] || '/';
    return p.length > 1 ? p.replace(/\/+$/, '') : p;
};

/** The page a browser probe opens first; undefined for another kind or a probe that does not start with a goto. */
function firstPage(probe: Probe): string | undefined {
    if (probe.spec.kind !== 'browser') return undefined;
    const first = probe.spec.steps[0];
    return first && 'goto' in first ? pagePath(first.goto) : undefined;
}

/** The browser intent checks a planned probe gets: those of the page it opens first. */
export function browserIntentChecksFor(planned: Probe, intents: readonly BrowserIntent[]): BrowserIntent[] {
    const page = firstPage(planned);
    if (page === undefined) return [];
    return intents.filter((i) => pagePath(i.page) === page);
}

/** The indexes of the expectText steps that read exactly this selector. */
function readingSteps(spec: BrowserSpec, selector: string): number[] {
    return spec.steps.flatMap((s, i) => ('expectText' in s && s.expectText[0].trim() === selector.trim() ? [i] : []));
}

const ID_SELECTOR = /^#[A-Za-z][\w-]*$/;

/**
 * Whether a step's selector reads what an assertion's selector reads: the
 * same selector, or one inside an element found by id (`#orders li` under
 * `#orders`, a descendant or child combinator). Never a selector list, a
 * sibling (`~`, `+`), or a descendant of a class or tag selector (another
 * element of that class may hold the step's first match).
 */
export function selectorCovers(assertion: string, step: string): boolean {
    const a = assertion.trim();
    const s = step.trim();
    if (s === a) return true;
    if (!ID_SELECTOR.test(a) || s.includes(',') || !s.startsWith(a)) return false;
    const rest = s.slice(a.length);
    if (!/^(\s|>)/.test(rest)) return false;
    const next = rest.trim();
    return next.length > 0 && !/^[~+]/.test(next) && !/^>\s*$/.test(next);
}

const healthyBase = (steps: GateStep[]) => steps.filter((s) => s.executor === 'observer' && s.side === 'base');

/**
 * Which fields that differ the held assertions cover (docs "covered"):
 * - `step.N.value` when step N is an expectText whose selector is covered, or
 *   a step the PR passed (`ok`) on every round that main never played
 *   (`fail:skipped` on every round: an earlier step stopped it);
 * - `steps`, when every position whose outcome differs is such a step;
 * - `pixels.N` only beside a covered text step: a picture alone never.
 * Anything else (another step's value, a step the PR skipped or failed, the
 * network, the console, the DOM) is not covered.
 */
function coversEveryDifference(differing: string[], spec: BrowserSpec, selectors: string[], base: GateStep[], pr: GateStep[]): boolean {
    const coveredStep = (i: number) => {
        const s = spec.steps[i];
        return !!s && 'expectText' in s && selectors.some((a) => selectorCovers(a, s.expectText[0]));
    };
    const tokensOf = (rounds: GateStep[]) => rounds.map((r) => (r.fields.steps ?? '').split(','));
    const b = tokensOf(base);
    const p = tokensOf(pr);
    // Main stopped before this step (an earlier one failed) and the PR passed it: no outcome of main to differ from.
    const unplayedOnMain = (i: number) => p.every((t) => t[i] === 'ok') && b.every((t) => t[i] === 'fail:skipped');
    const stepsCovered = () => {
        const lengths = new Set([...b, ...p].map((t) => t.length));
        if (lengths.size !== 1) return false;
        const [length] = lengths;
        for (let i = 0; i < length; i++) {
            const all = new Set([...b, ...p].map((t) => t[i]));
            if (all.size === 1 || coveredStep(i) || unplayedOnMain(i)) continue;
            return false;
        }
        return true;
    };
    const text = differing.filter((f) => !f.startsWith('pixels.'));
    if (!text.length) return false;
    return text.every((f) => {
        if (f === 'steps') return stepsCovered();
        const m = /^step\.(\d+)\.value$/.exec(f);
        return !!m && (coveredStep(Number(m[1])) || unplayedOnMain(Number(m[1])));
    });
}

/** A quoted value right after `name=`, as markup writes an attribute (`label="…"`, `title={'…'}`); an assignment has spaces around its `=`. */
const ATTRIBUTE_BEFORE = /(?:^|\s)[\w:@.-]+=\{?["'`]$/;
/** A diff row that is only a comment: it shows nothing, and declares no attribute. */
const COMMENT_LINE = /^[+-]\s*(?:\/\/|\/\*|\*|<!--|\{\/\*|#\s)/;
const MAX_ROW_CHARS = 2_000;

/**
 * Whether the diff adds this text only as whole values of markup attributes. An attribute may be read aloud
 * (`aria-label`, a component's `label`) and never painted, so a page that does not show it is not a page that lacks it.
 */
export function addedOnlyInAttributes(text: string, files: readonly { patch?: string }[]): boolean {
    let found = false;
    for (const row of files.flatMap((f) => (f.patch ?? '').split('\n'))) {
        if (!/^[+-]/.test(row) || COMMENT_LINE.test(row) || !row.includes(text)) continue;
        // Generated or minified code is not read: the failure stands.
        if (row.length > MAX_ROW_CHARS) return false;
        for (let i = row.indexOf(text); i >= 0; i = row.indexOf(text, i + text.length)) {
            const attribute = ATTRIBUTE_BEFORE.test(row.slice(1, i)) && /["'`]/.test(row.charAt(i + text.length));
            // Shown as text on the PR, or on main until this PR: a page without it lacks it.
            if (!attribute) return false;
            found ||= row.startsWith('+');
        }
    }
    return found;
}

const QUOTED = /`([^`]+)`|"([^"]+)"|“([^”]+)”|«([^»]+)»|\*\*([^*]+)\*\*|(?<!\w)'([^']+)'(?!\w)/g;

const quotedIn = (sentence: string, text: string): boolean =>
    [...sentence.matchAll(QUOTED)].some((m) => m.slice(1).some((q) => q?.toLowerCase().includes(text.toLowerCase())));

const linesOf = (text: string) => text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

/** A line that is only an amount, a time or a code (`R$ 7,70`, `12:30`, `BA001`): a part of a row, never a row. */
const onlyAFigure = (line: string) => /\d/.test(line) && !/\p{Ll}/u.test(line) && (line.match(/\p{L}/gu)?.length ?? 0) <= 4;

/**
 * Whether the list draws each row on several lines (a heading, a name, a price): most lines hold none of the words, one of
 * those is only a figure, each is on main word for word, and some line does hold a word. "Every line" then asks it of
 * lines that are no row. A list of plain names has no such line, and a name without the words still fails.
 */
function rowsTakeSeveralLines(words: readonly string[], pr: string, base: readonly string[]): boolean {
    if (!base.length || base.some(clipped)) return false;
    const onMain = new Set(base.flatMap(linesOf));
    const has = (l: string) => words.some((w) => l.toLowerCase().includes(w.toLowerCase()));
    const lines = linesOf(pr);
    const holding = lines.filter(has);
    const others = lines.filter((l) => !has(l));
    return holding.length > 0 && holding.length < others.length && others.some(onlyAFigure) && others.every((l) => onMain.has(l));
}

/**
 * Whether the text is the author's own words and not what the page writes: the sentence does not quote it, and no line of
 * the diff has it ("Show remaining actions" for a page that writes "105 actions left") or one writes it in other letters
 * ("the stores left out" for a new section titled "Left out: ..."). A part of the page without it lacks nothing. Where
 * main wrote those very words and the PR takes them away, or in a line too long to read, the page does lack them.
 */
export function onlyDescribed(text: string, sentence: string, files: readonly { patch?: string }[]): boolean {
    if (quotedIn(sentence, text)) return false;
    const lower = text.toLowerCase();
    const rows = files.flatMap((f) => (f.patch ?? '').split('\n')).filter((row) => row && !COMMENT_LINE.test(row));
    const having = rows.filter((row) => row.toLowerCase().includes(lower));
    if (having.some((row) => row.length > MAX_ROW_CHARS || (row.startsWith('-') && row.includes(text)))) return false;
    return rows.length > 0 && (!having.length || having.some((row) => row.startsWith('+') && !row.includes(text)));
}

/** What one text step read on each side. */
export interface PageRead {
    base: string[];
    pr: string[];
}

/** Everything the planned browser probes that open this probe's page read on it, on both sides. */
export function readsOfPage(probe: Probe, planned: readonly Probe[], steps: readonly GateStep[], pinnedImageId: string): PageRead[] {
    const page = firstPage(probe);
    if (page === undefined) return [];
    const stepsOf = Map.groupBy(steps, (s) => s.probeId);
    return planned.flatMap((p) => {
        if (p.spec.kind !== 'browser' || firstPage(p) !== page) return [];
        const own = stepsOf.get(p.id) ?? [];
        const base = healthyBase(own);
        const pr = prRounds(own, pinnedImageId);
        // What it reads after it opens another page is not of this one.
        const left = p.spec.steps.findIndex((s, i) => i > 0 && 'goto' in s && pagePath(s.goto) !== page);
        return p.spec.steps.slice(0, left < 0 ? undefined : left).flatMap((s, i) => {
            if (!('expectText' in s)) return [];
            const texts = (rounds: GateStep[]) => rounds.flatMap((r) => r.fields[`step.${i}.value`] ?? []);
            return [{ base: texts(base), pr: texts(pr) }];
        });
    });
}

/**
 * Whether the PR shows this text in some part of the page where main did not. The author picks the part a sentence is about
 * from selectors alone, so a text it looks for in one part and the PR added to another is not a text the page lacks.
 */
const newOnPage = (text: string, reads: readonly PageRead[]) =>
    reads.some((r) => r.base.length > 0 && r.pr.length > 0 && r.pr.every((t) => t.includes(text)) && !r.base.some((t) => t.includes(text) || clipped(t)));

function evaluate(check: BrowserIntent, spec: BrowserSpec, rounds: GateStep[], files: readonly { patch?: string }[], reads: readonly PageRead[], base: GateStep[]): StatedIntentResult {
    const failures: StatedIntentResult['failures'] = [];
    let held = 0;
    let inconclusive = 0;
    for (const a of check.assertions) {
        const outcomes = rounds.map((r) => evaluateBrowserIntentAssertion(a, textOf(a, spec, r)));
        const failed = outcomes.find((o) => o.outcome === 'failed');
        const saysNothing =
            a.kind === 'textIncludes'
                ? () => addedOnlyInAttributes(a.value, files) || onlyDescribed(a.value, check.intent.quote, files) || newOnPage(a.value, reads)
                : () => rounds.every((r) => rowsTakeSeveralLines(a.anyOf, textOf(a, spec, r) ?? '', base.flatMap((b) => textOf(a, spec, b) ?? [])));
        if (failed && saysNothing()) inconclusive++;
        else if (failed) failures.push({ assertion: cut(browserIntentAssertionText(a)), expected: cut(failed.expected), received: cut(failed.received) });
        else if (!outcomes.length || outcomes.some((o) => o.outcome === 'inconclusive')) inconclusive++;
        else held++;
    }
    return { probeId: check.id, quote: check.intent.quote, source: check.intent.source, assertions: check.assertions.length, held, inconclusive, rounds: rounds.length, failures };
}

/** The text the selector held on one round: the first expectText step that read it and has a value. */
function textOf(a: BrowserIntentAssertion, spec: BrowserSpec, round: GateStep): string | undefined {
    for (const i of readingSteps(spec, a.selector)) {
        const v = round.fields[`step.${i}.value`];
        if (v !== undefined) return v;
    }
    return undefined;
}

/**
 * The planned browser probe's verdict once the checks of its page are read on
 * its PR rounds. A failed assertion is recorded and the decision stands (the
 * PR does not do what it says, and the difference stays a finding). A
 * `behavior_change` becomes a `described_change` only when every assertion of
 * every check held on every PR round, no check is from Kody's summary, and
 * the checks cover every differing field. `files` is the PR's diff without its
 * tests: a label it adds only as an attribute, or words only the PR's text has, are not what the page fails to show.
 * `reads` is what every planned probe of the page read (`readsOfPage`).
 */
export function decideBrowserIntent<D extends VerdictLike>(
    decision: D,
    steps: GateStep[],
    probe: Probe,
    checks: readonly BrowserIntent[],
    opts: { pinnedImageId: string; files?: readonly { patch?: string }[]; reads?: readonly PageRead[] },
): { decision: D; statedIntents: StatedIntentResult[] } {
    if (probe.spec.kind !== 'browser' || !checks.length) return { decision, statedIntents: [] };
    const spec = probe.spec;
    const rounds = prRounds(steps, opts.pinnedImageId);
    if (!rounds.length) return { decision, statedIntents: [] };
    const base = healthyBase(steps);
    const statedIntents = checks.map((c) => evaluate(c, spec, rounds, opts.files ?? [], opts.reads ?? [], base));
    if (statedIntents.some((r) => r.failures.length || r.inconclusive)) return { decision, statedIntents };
    if (checks.some((c) => c.intent.source === KODY_SUMMARY_SOURCE)) return { decision, statedIntents };
    if (decision.verdict !== 'finding' || decision.findingKind !== 'behavior_change') return { decision, statedIntents };
    const selectors = checks.flatMap((c) => c.assertions.map((a) => a.selector));
    if (!base.length || !coversEveryDifference(decision.differingFields ?? [], spec, selectors, base, rounds)) return { decision, statedIntents };
    const { findingKind: _kind, intendedChange: _intended, ...rest } = decision;
    return {
        decision: { ...rest, verdict: 'described_change', reason: "every difference from main on this page is what the pull request's own text says it shows, and it held on every PR round" } as unknown as D,
        statedIntents,
    };
}
