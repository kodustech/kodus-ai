import { createHash } from 'node:crypto';

import type {
    BusinessValidationOutcome,
    Task,
    TaskCheck,
} from './business-validation.types';
import { taskPasses } from './check-policy';
import type {
    OutOfScopeChange,
    ValidationResult,
} from './judge/validation.types';
import { deriveStatus } from './judge/validation-verdict';
import type { RunTask } from './runs/validation-run.model';

/**
 * A re-check on top of the PR's previous run: what a reviewer accepted stays
 * accepted (UC-37), and a requirement whose state changed says what it was
 * ("was missing", UC-34). `sameCommit`: the previous run judged the same
 * head, so an out-of-scope change reworded on the same files is the same one
 * (`matchOutOfScope`).
 */
export function carryOver(
    outcome: BusinessValidationOutcome,
    previous: RunTask[] | undefined,
    { sameCommit = false }: { sameCommit?: boolean } = {},
): BusinessValidationOutcome {
    if (outcome.kind !== 'validated' || !previous?.length) {
        return outcome;
    }
    const checks = outcome.checks.map((check) => {
        const before = previous.find((t) => t.id === check.task.id);
        return before ? applyPrevious(check, before, sameCommit) : check;
    });
    return { ...outcome, checks, passed: checks.every((c) => c.passed) };
}

function applyPrevious(
    check: TaskCheck,
    before: RunTask,
    sameCommit: boolean,
): TaskCheck {
    const current = check.verdict.requirements ?? [];
    // Likeness may only stand in for the same text when the task's text is
    // the one the acceptance was given on: edited, "on the orders page"
    // would hand its acceptance to "on the invoices page".
    const sameTask =
        !!before.textHash &&
        before.textHash === (check.textHash ?? taskTextHash(check.task));
    const priors = matchPrevious(
        current.map((r) => r.requirement),
        before.requirements.map((r) => r.requirement),
        { similar: sameTask },
    );
    const requirements = current.map((r, i) => {
        const at = priors[i];
        const prior = at === undefined ? undefined : before.requirements[at];
        if (!prior) {
            return r;
        }
        return {
            ...r,
            ...(prior.accepted && r.state !== 'met'
                ? { accepted: prior.accepted }
                : {}),
            ...(prior.state !== r.state ? { previousState: prior.state } : {}),
        };
    });
    const acceptedChanges = new Map(
        before.outOfScope
            .filter((c) => c.accepted)
            .map((c) => [requirementKey(c.change), c.accepted!]),
    );
    const currentChanges = check.verdict.outOfScope ?? [];
    const earlier = matchChanges(currentChanges, before.outOfScope, {
        sameCommit,
    });
    const outOfScope = currentChanges.map((c, i) => {
        const accepted =
            acceptedChanges.get(requirementKey(c.change)) ??
            sharedAcceptance(
                (earlier[i] ?? []).map((j) => before.outOfScope[j]),
            );
        return accepted ? { ...c, accepted } : c;
    });
    const verdict: ValidationResult = {
        ...check.verdict,
        requirements,
        outOfScope,
        ...deriveStatus({ ...check.verdict, requirements, outOfScope }),
    };
    return {
        ...check,
        verdict,
        passed: taskPasses(verdict, check.reference?.intent),
    };
}

/** How alike two re-quotes of one criterion must be, in shared words. */
const SAME_REQUIREMENT = 0.8;

/**
 * For each requirement of this run, the index of the same one in the last
 * run. The judge re-quotes the task on every run, and a re-quote may cut a
 * sentence or merge two bullets: the exact text wins, then, when `similar`
 * (the task's text is unchanged), the most alike one, each earlier requirement taken once. Numbers, symbols and negation
 * must match: "count > 10" never takes "count < 10"'s acceptance, nor "must
 * not export" the one of "must export".
 */
export function matchPrevious(
    now: string[],
    before: string[],
    { similar = true }: { similar?: boolean } = {},
): Array<number | undefined> {
    const taken = new Set<number>();
    const result: Array<number | undefined> = now.map(() => undefined);
    const byKey = new Map<string, number[]>();
    before.forEach((text, j) => {
        const key = requirementKey(text);
        byKey.set(key, [...(byKey.get(key) ?? []), j]);
    });
    now.forEach((text, i) => {
        const exact = byKey.get(requirementKey(text))?.shift();
        if (exact !== undefined) {
            taken.add(exact);
            result[i] = exact;
        }
    });
    if (!similar) {
        return result;
    }
    const pairs: Array<{ i: number; j: number; score: number }> = [];
    now.forEach((text, i) => {
        if (result[i] !== undefined) {
            return;
        }
        before.forEach((earlier, j) => {
            if (
                taken.has(j) ||
                signs(text) !== signs(earlier) ||
                negated(text) !== negated(earlier)
            ) {
                return;
            }
            const score = overlap(words(text), words(earlier));
            if (score >= SAME_REQUIREMENT) {
                pairs.push({ i, j, score });
            }
        });
    });
    for (const { i, j } of pairs.sort((a, b) => b.score - a.score)) {
        if (result[i] === undefined && !taken.has(j)) {
            taken.add(j);
            result[i] = j;
        }
    }
    return result;
}

/**
 * For each out-of-scope change of this run, the index of the same one in the
 * last run, each earlier change taken once. The exact text wins. On the same
 * commit the code is the same and only the judge's wording changes, so a
 * change citing the same set of files is the same one, when no other
 * unmatched change on either side cites that set: two changes on one file,
 * both reworded, can't be told apart, so neither is matched (QA of #2681).
 * Across commits only the text counts: a new push can put a different change
 * in the same file, and its wording shares most words with the last one
 * ("Adds …, which the task does not ask for"), so no likeness tells them
 * apart, and an acceptance must not move to a change nobody reviewed.
 */
export function matchOutOfScope(
    now: readonly OutOfScopeChange[],
    before: readonly OutOfScopeChange[],
    { sameCommit }: { sameCommit: boolean },
): Array<number | undefined> {
    const taken = new Set<number>();
    const result: Array<number | undefined> = now.map(() => undefined);
    const byKey = new Map<string, number[]>();
    before.forEach((c, j) => {
        const key = requirementKey(c.change);
        byKey.set(key, [...(byKey.get(key) ?? []), j]);
    });
    now.forEach((c, i) => {
        const exact = byKey.get(requirementKey(c.change))?.shift();
        if (exact !== undefined) {
            taken.add(exact);
            result[i] = exact;
        }
    });
    if (!sameCommit) {
        return result;
    }
    const countFiles = (
        changes: readonly OutOfScopeChange[],
        open: (k: number) => boolean,
    ) => {
        const counts = new Map<string, number>();
        changes.forEach((c, k) => {
            const key = citedFiles(c);
            if (key && open(k)) counts.set(key, (counts.get(key) ?? 0) + 1);
        });
        return counts;
    };
    const nowCounts = countFiles(now, (i) => result[i] === undefined);
    const beforeCounts = countFiles(before, (j) => !taken.has(j));
    now.forEach((c, i) => {
        const key = citedFiles(c);
        if (
            result[i] !== undefined ||
            !key ||
            nowCounts.get(key) !== 1 ||
            beforeCounts.get(key) !== 1
        ) {
            return;
        }
        const j = before.findIndex(
            (b, k) => !taken.has(k) && citedFiles(b) === key,
        );
        taken.add(j);
        result[i] = j;
    });
    return result;
}

/**
 * For each out-of-scope change of this run, the earlier changes it is: one,
 * by `matchOutOfScope`, or several, when on one commit the judge split or
 * merged them by file (`matchRegrouped`). A part of a split may keep the
 * whole's exact text (QA of #2804): on one commit a text match whose files
 * differ yields to a clean regrouping, and stands only when none takes its
 * earlier change, so no earlier change is counted twice.
 */
export function matchChanges(
    now: readonly OutOfScopeChange[],
    before: readonly OutOfScopeChange[],
    { sameCommit }: { sameCommit: boolean },
): Array<number[] | undefined> {
    const matched = matchOutOfScope(now, before, { sameCommit });
    if (!sameCommit) {
        return matched.map((j) => (j === undefined ? undefined : [j]));
    }
    const sameFiles = (i: number, j: number) =>
        citedFiles(now[i]) === citedFiles(before[j]);
    const firm = matched.map((j, i) =>
        j !== undefined && sameFiles(i, j) ? j : undefined,
    );
    // A text match yields only to a regrouping that accounts for a change
    // the text matching left over. One that only reshuffles text-matched
    // changes is a file moved between them, and each stays the change with
    // its text (#2819 review).
    const tried = matchRegrouped(now, before, firm);
    const textTaken = new Set(matched.filter((j) => j !== undefined));
    const accountsForLeftover = (i: number) => {
        const group = now
            .map((_, k) => k)
            .filter((k) => tried[k]?.some((j) => tried[i]!.includes(j)));
        return group.some(
            (k) =>
                matched[k] === undefined ||
                tried[k]!.some((j) => !textTaken.has(j)),
        );
    };
    // The earlier changes such a regrouping takes. A text match yields only
    // when its own earlier change is one of them: its change sitting in such
    // a regrouping is not enough, the regrouping may take another earlier
    // change (#2819 review, the accepted change reworded beside a moved file).
    const claimed = new Set(
        now.flatMap((_, i) =>
            tried[i] && accountsForLeftover(i) ? tried[i] : [],
        ),
    );
    const kept = matched.map((j, i) =>
        firm[i] !== undefined || (j !== undefined && !claimed.has(j))
            ? j
            : undefined,
    );
    const regrouped = matchRegrouped(now, before, kept);
    const regroupedBefore = new Set(regrouped.flatMap((r) => r ?? []));
    return now.map((_, i) => {
        if (regrouped[i]) return regrouped[i];
        const j = matched[i];
        return j === undefined || regroupedBefore.has(j) ? undefined : [j];
    });
}

/**
 * On one commit, the out-of-scope changes the judge split or merged by file
 * since the last run: for each change of this run left unmatched by
 * `matchOutOfScope`, the earlier changes it regroups. One earlier change on
 * `a.ts` and `b.ts` may come back as one change per file (QA of #2788), or
 * the other way round. Only a clean regrouping counts: the parts cite no file
 * in common, together they cite exactly the files of the whole, and no other
 * unmatched change could hold them. A change dropped, or added, on a file
 * another change also cites is not a regrouping.
 */
export function matchRegrouped(
    now: readonly OutOfScopeChange[],
    before: readonly OutOfScopeChange[],
    matched: ReadonlyArray<number | undefined>,
): Array<number[] | undefined> {
    const taken = new Set(matched);
    const openNow = now
        .map((_, i) => i)
        .filter((i) => matched[i] === undefined && changeFiles(now[i]).length);
    const openBefore = before
        .map((_, j) => j)
        .filter((j) => !taken.has(j) && changeFiles(before[j]).length);
    const result: Array<number[] | undefined> = now.map(() => undefined);
    const splitBefore = new Set<number>();
    // Split: several of this run's changes are one earlier change.
    for (const j of openBefore) {
        const whole = changeFiles(before[j]);
        const parts = openNow.filter((i) => {
            const files = changeFiles(now[i]);
            return (
                within(files, whole) &&
                openBefore.filter((k) => within(files, changeFiles(before[k])))
                    .length === 1
            );
        });
        if (
            cleanSplit(
                parts.map((i) => changeFiles(now[i])),
                whole,
            )
        ) {
            parts.forEach((i) => (result[i] = [j]));
            splitBefore.add(j);
        }
    }
    // Merge: one of this run's changes is several earlier ones. An earlier
    // change already split is accounted for: as a part here too it would
    // let a change on its files and more read as the same (#2804 review).
    for (const i of openNow) {
        if (result[i]) continue;
        const whole = changeFiles(now[i]);
        const parts = openBefore.filter((j) => {
            const files = changeFiles(before[j]);
            return (
                !splitBefore.has(j) &&
                within(files, whole) &&
                openNow.filter((k) => within(files, changeFiles(now[k])))
                    .length === 1
            );
        });
        if (
            cleanSplit(
                parts.map((j) => changeFiles(before[j])),
                whole,
            )
        ) {
            result[i] = parts;
        }
    }
    return result;
}

/**
 * Two or more parts that together cite exactly `whole`, each file once:
 * as many citations as files, and every file cited, leaves no room for a
 * file two parts share.
 */
function cleanSplit(parts: string[][], whole: string[]): boolean {
    const cited = parts.flat();
    return (
        parts.length >= 2 &&
        cited.length === whole.length &&
        within(whole, cited)
    );
}

function within(files: string[], of: string[]): boolean {
    return files.every((f) => of.includes(f));
}

/** The acceptance a regrouped change keeps: the one every part had. */
function sharedAcceptance(
    parts: readonly OutOfScopeChange[],
): OutOfScopeChange['accepted'] {
    const first = parts[0]?.accepted;
    const same = (a: OutOfScopeChange['accepted']) =>
        !!a &&
        a.by === first!.by &&
        (a.reason ?? null) === (first!.reason ?? null) &&
        (a.movedTo ?? null) === (first!.movedTo ?? null);
    return first && parts.every((p) => same(p.accepted)) ? first : undefined;
}

/** The distinct files a change cites, sorted. */
export function changeFiles(change: OutOfScopeChange): string[] {
    return [...new Set((change.evidence ?? []).map((e) => e.file))]
        .filter(Boolean)
        .sort();
}

/** The files a change cites, as one key; empty when it cites none. */
function citedFiles(change: OutOfScopeChange): string {
    return changeFiles(change).join('\n');
}

function words(text: string): Set<string> {
    return new Set(
        requirementKey(text)
            .split(/[^\p{L}\p{N}]+/u)
            .filter((w) => w.length > 2),
    );
}

/** The numbers and comparison signs, which must agree for two texts to be one requirement. */
function signs(text: string): string {
    return (withoutLabel(text).match(/\d+(?:[.,]\d+)?|[<>=≤≥≠]+/g) ?? [])
        .sort()
        .join(' ');
}

/**
 * A label the judge puts before a requirement on one run and not the next:
 * "AC1:", "AC-2 –", "[R3]", "Requirement 4.", "1." or "2)". Its number is
 * the criterion's position, not part of what it asks, and counted as one it
 * kept "AC2: X" from ever matching "X" (QA of #2788). A number the
 * requirement itself starts with ("10 items per page", "1.5 s timeout")
 * has no label word and no separator after it, and stays.
 *
 * Joined to its word ("AC1", "AC-2", "RF#3", "R2"), one or two digits, or a
 * zero-padded number ("RF001", "REQ-001", common in pt-BR specs, QA of
 * #2804), are a position with or without a separator; three or four digits
 * not padded are one only before a separator ("RF100:"). Apart from its word
 * ("Requirement 4.", "Critério de aceite 1:") the number needs a separator,
 * so "AC 12 volts", "AC 220 volts" and "RF 100 MHz" stay. Bare, it needs
 * one too ("1.", "2)", "001."), and "100. Users" stays.
 *
 * It may sit behind a bullet, a checkbox or a quote ("- [ ] AC1:", "> AC1:")
 * and be in pt-BR ("CA1:", "RF01:", "Critério de aceite 1:") or Gherkin
 * ("Scenario 1:", "Cenário 2:") (#2804 review), or name a user story, use
 * case or test case ("US-001:", "UC-001:", "HU-001:", "CT001:",
 * "Requisito Funcional 001:") (#2821).
 */
// Each run of spaces sits after something it can't be (a bracket, a
// separator): two optional runs side by side made a long run of spaces
// take seconds to reject (CodeQL on #2804).
const LABEL_WORD = String.raw`(?:acceptance\s+criteri(?:on|a)|criteri(?:on|a)|crit[ée]rio(?:\s+de\s+(?:aceita[çc][ãa]o|aceite))?|cen[aá]rio|scenario|requirement|requisito(?:\s+funcional)?|req|ac|ca|rf|rnf|rn|us|uc|hu|ct)`;
const LABEL_SEPARATOR = String.raw`[:.)\-–—]`;
const LABEL = new RegExp(
    String.raw`^[\s•>-]*(?:\[[ xX]\]\s*)?(?:[[(]\s*)?(?:` +
        // Joined: "AC1", "AC-001", "RF#3", "R2", "RF100:".
        String.raw`(?:${LABEL_WORD}(?:\s*[-#]\s*)?|r)(?:(?:0\d{1,3}|\d{1,2})(?:\.\d{1,2})*(?:\s*[)\]])?(?:\s*${LABEL_SEPARATOR})?|\d{3,4}(?:\.\d{1,2})*(?:\s*[)\]])?\s*${LABEL_SEPARATOR})` +
        // Apart: "Requirement 4.", "ac 3:", "[AC 1]".
        String.raw`|${LABEL_WORD}\s+\d{1,4}(?:\.\d{1,2})*(?:\s*[)\]](?:\s*${LABEL_SEPARATOR})?|\s*${LABEL_SEPARATOR})` +
        // Bare: "1.", "2)", "(1)", "001.".
        String.raw`|(?:0\d{1,3}|\d{1,2})(?:\.\d{1,2})*\s*(?:[)\]](?:\s*[:.\-–—])?|[:.])` +
        String.raw`)\s+`,
    'iu',
);

/**
 * The requirement without its label, for matching only (never shown).
 * Emphasis markers go first ("**AC1:**", "`AC1`:"): matched inside the
 * pattern they would bring back the slow shape CodeQL flagged.
 */
export function withoutLabel(text: string): string {
    return text.replace(/[*_`]/g, '').replace(LABEL, '');
}

const NEGATION =
    /\b(?:not|no|never|none|nor|without|cannot|não|nao|nunca|sem|nenhum|nenhuma)\b|n['’]t\b/iu;

/** "Must export" and "must not export" share every word but are opposites. */
function negated(text: string): boolean {
    return NEGATION.test(text);
}

/** Shared words over the smaller text's words: a cut sentence still matches. */
function overlap(a: Set<string>, b: Set<string>): number {
    if (!a.size || !b.size) {
        return 0;
    }
    let shared = 0;
    for (const word of a) {
        if (b.has(word)) {
            shared += 1;
        }
    }
    return shared / Math.min(a.size, b.size);
}

/**
 * Requirements are matched by their text, ignoring case, spacing, the
 * punctuation around it ("reload" and "reload!") and a leading label
 * ("AC1: reload"). Symbols inside stay:
 * "count > 10" and "count < 10" are different requirements, and one must
 * not inherit the other's acceptance.
 */
export function requirementKey(text: string): string {
    return trimToWords(withoutLabel(text).toLowerCase().replace(/\s+/g, ' '));
}

const WORD_CHAR = /[\p{L}\p{N}]/u;

/**
 * The text from its first letter or digit to its last. A scan, not
 * `/[^\p{L}\p{N}]+$/`: that regex retries from every position, so a long
 * run of punctuation inside the text took seconds.
 */
function trimToWords(text: string): string {
    const chars = Array.from(text);
    const first = chars.findIndex((c) => WORD_CHAR.test(c));
    if (first < 0) {
        return '';
    }
    let last = chars.length - 1;
    while (!WORD_CHAR.test(chars[last])) {
        last -= 1;
    }
    return chars.slice(first, last + 1).join('');
}

/** What the judge read of a task, hashed: its title, text and fields. */
export function taskTextHash(task: Task): string | undefined {
    if (task.description === undefined && !task.fields) {
        return undefined;
    }
    return createHash('sha256')
        .update(
            JSON.stringify([
                task.title ?? '',
                // Only the fence delimiter lines carry the random name; content lines
                // are always quoted, so they never match.
                (task.description ?? '').replace(
                    /^<(\/?)artifact_data_[0-9a-f]{16}>$/gm,
                    '<$1artifact_data>',
                ),
                task.fields ?? {},
            ]),
        )
        .digest('hex');
}
