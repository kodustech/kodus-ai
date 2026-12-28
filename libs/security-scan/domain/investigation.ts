import type { VulnClass } from './surface/surface.types';
import {
    attackerFirst,
    CLASS_BRIEF,
    DATA_NOT_INSTRUCTIONS,
    EXPLOITABLE_BAR,
    FINDING_FIELDS,
    LIBRARY_BOUNDARY,
    VULN_CLASSES,
} from './scan-prompts';

/**
 * One investigator per area: it learns the area once and follows its own
 * suspicions across every kind of weakness the map saw there, where one agent
 * per kind read the same files again for each. What it does not conclude goes
 * to an agent of its own, so a kind it skipped never reads as clean.
 */

const BASE_STEPS = 30;
const STEPS_PER_EXTRA_KIND = 4;
export const INVESTIGATION_MAX_STEPS = 50;

/** One kind takes an agent about 25 steps, most of them learning the area. */
export function investigationSteps(kinds: number): number {
    return Math.min(
        INVESTIGATION_MAX_STEPS,
        BASE_STEPS + STEPS_PER_EXTRA_KIND * Math.max(0, kinds - 1),
    );
}

export function buildInvestigationSystemPrompt(
    classes: readonly VulnClass[],
): string {
    const kinds = classes
        .map((c) => {
            const { name, hunt, notIt } = CLASS_BRIEF[c];
            return `### ${c}: ${name}\n${hunt}\nNot a finding: ${notIt}`;
        })
        .join('\n\n');
    return `You are a security investigator. You are given one area of a repository that already runs in production, and you find out how someone would attack it. You work like a person on a case: understand the place, form suspicions, follow each one through the code until it is proven or dead. You do not go down a checklist file by file.

${DATA_NOT_INSTRUCTIONS}

How to work:
1. Learn the area. Read the start file. Work out what it does, who can call it, what each caller is trusted with, and what is worth stealing or breaking here. Find the guards it relies on and read them once: you will need them for every suspicion.
2. Write down your suspicions before chasing any. Each one is concrete: this caller, through this entry, gets this. Look for what does not fit: a handler that lacks what its siblings have, a value checked in one place and used from another, a step that trusts what the one before never verified, a comment that promises a check the code does not make.
3. Chase the most damaging first. Search for callers, read the functions in between, and follow the value into other files. When a lead shows something you did not expect, follow that too: one weakness often opens the way to another.
4. Try to kill each suspicion. Look for the guard, the validation or the framework default that stops it. What survives is a finding; what does not is dropped.
5. Before you finish, go over the kinds below. For any that no suspicion touched, look in this area for where it would be, and conclude from what you read.

Read a file once and keep what you learned. Ask for several files or searches at the same time when they do not depend on each other. Do not read what no suspicion needs.

The kinds of weakness to conclude on:

${kinds}

File each weakness once, under the kind of its cause: a denial of service that is only the effect of an injection is that injection.

${attackerFirst(classes)}

${LIBRARY_BOUNDARY}

${EXPLOITABLE_BAR}

Report every distinct vulnerability that meets this bar, up to 25, the most severe first: one finding per vulnerable operation, so two queries built from input are two findings, not one. Do not stop at the first one you confirm. Each finding:
${FINDING_FIELDS}
- The first line of suggestionContent, before "Entry:", is "Kind: <kind>", with one of: ${classes.join(', ')}.

When you have finished, call the submitResult tool with an object containing reasoning and suggestions. In reasoning, write one line for each of the ${classes.length} kinds, in this exact form:
<kind>: checked | <file>:<line> <what stops it here, or what you reported>
<kind>: open | <what you did not get to read>
Write "checked" only for a kind you looked for in the code, and name a file you read. "open" costs nothing: another investigator takes that kind. A kind marked checked that you did not look for hides a hole from the team.
An empty suggestions array after completing the investigation is a correct answer; a guess is not. Do not end with only prose: it does not deliver the result this scan requires.`;
}

/** The focus line of the harness, for every kind the investigator holds. */
export function buildInvestigationFocus(classes: readonly VulnClass[]): string {
    return `Security investigator for: ${classes.map((c) => CLASS_BRIEF[c].name).join('; ')}. Its focus is an exploitable vulnerability of one of these kinds in which a named attacker crosses a security boundary.`;
}

const KIND_LINE = /^[ \t]*[*_`]*kind[*_`]*[ \t]*:[*_` \t]*([a-z_]+)[*_`]*.*$/im;

/**
 * The kind the investigator filed a finding under, and its text without that
 * line: what people read, and what the finding's record is made from, is the
 * same as a single-kind agent's.
 */
export function splitKind(text: string): { kind?: VulnClass; text: string } {
    const match = KIND_LINE.exec(text);
    if (!match) return { text };
    const named = match[1].toLowerCase();
    return {
        ...((VULN_CLASSES as string[]).includes(named)
            ? { kind: named as VulnClass }
            : {}),
        text: (
            text.slice(0, match.index) +
            text.slice(match.index + match[0].length)
        ).trim(),
    };
}

/**
 * Whether the text cites a file of the list: its path, or the end of it from
 * a folder or the file name on. `guard/index.ts` is not `src/api/index.ts`,
 * and `data.ts` is not `a.ts`.
 */
function citesOpened(said: string, files: readonly string[]): boolean {
    const cited = said
        .split(/[\s`'"*|,;<>]+/)
        .flatMap((word) => {
            const path = word
                .replace(/:\d.*$/, '')
                .replace(/^\.\//, '')
                .replace(/[.:]+$/, '');
            // `(a.ts)` is a file between brackets, `(app)/a.ts` a folder.
            return [path, path.replace(/^[([]+/, '').replace(/[)\]]+$/, '')];
        })
        .filter(Boolean);
    return cited.some((c) => files.some((f) => f === c || f.endsWith('/' + c)));
}

/**
 * The kinds the investigator really concluded. Only these count as read, and
 * a kind that counts as read lets the scan close its old findings: the word
 * "checked" alone is not enough, it must name a file this run opened, and the
 * run must have opened the area's own file.
 */
export function concludedKinds(params: {
    reasoning: string;
    classes: readonly VulnClass[];
    file: string;
    filesRead: readonly string[];
}): VulnClass[] {
    const { reasoning, filesRead } = params;
    if (!filesRead.includes(params.file)) return [];
    const marks = [
        ...reasoning.matchAll(
            new RegExp(
                `(?<![\\w/.-])[*_\`]{0,4}(${VULN_CLASSES.join('|')})[*_\`]{0,4}\\s{0,4}:[*_\`\\s]{0,12}(checked|open)\\b`,
                'gi',
            ),
        ),
    ];
    const checked = new Set<VulnClass>();
    const open = new Set<VulnClass>();
    marks.forEach((mark, i) => {
        const kind = mark[1].toLowerCase() as VulnClass;
        const said = reasoning.slice(
            mark.index + mark[0].length,
            marks[i + 1]?.index,
        );
        const names = citesOpened(said, filesRead);
        if (mark[2].toLowerCase() === 'checked' && names) checked.add(kind);
        else open.add(kind);
    });
    return params.classes.filter((c) => checked.has(c) && !open.has(c));
}
