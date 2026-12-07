import { REST_OF_THE_DIFF, sliceWhole } from './pull-request-diff';
import type {
    BusinessValidationOutcome,
    JudgeTimeout,
    NotJudgedTask,
    Task,
    TaskCheck,
} from './business-validation.types';
import { countBlockers } from './check-policy';
import type {
    CodeLocation,
    OutOfScopeChange,
    RequirementVerdict,
} from './judge/validation.types';

/**
 * Invisible in the rendered comment, and how the comment is found again so a
 * re-check edits it instead of posting another (UC-34, UC-35).
 */
export const BUSINESS_LOGIC_COMMENT_MARKER = '<!-- kody-business-logic -->';

export const RERUN_COMMAND = '@kody -v business-logic';

/**
 * Tasks of a validated run Kody didn't check: too thin to check, or no usable
 * answer from the model. While any is left the run is not all met, whatever
 * the checked tasks say (#2724, #2747).
 */
export function uncheckedTasks(outcome: BusinessValidationOutcome): Task[] {
    return outcome.kind === 'validated'
        ? [
              ...outcome.thinTasks,
              ...(outcome.notJudged ?? []).map((n) => n.task),
          ]
        : [];
}

/**
 * The documents of checked tasks Kody didn't read, per task. A requirement in
 * one wasn't checked, so the PR isn't fully confirmed: never "all met",
 * "nothing left" or compliant while any is left (#2724).
 */
export function unreadByTask(
    outcome: BusinessValidationOutcome,
): Array<{ id: string; documents: string[] }> {
    return outcome.kind === 'validated'
        ? outcome.checks
              .filter((c) => c.task.unreadDocuments?.length)
              .map((c) => ({
                  id: c.task.id,
                  documents: c.task.unreadDocuments!,
              }))
        : [];
}

/** Whether a passing run left something unchecked: a task, or a document. */
export function notFullyChecked(outcome: BusinessValidationOutcome): boolean {
    return (
        uncheckedTasks(outcome).length > 0 || unreadByTask(outcome).length > 0
    );
}

const STATE_LABEL: Record<RequirementVerdict['state'], string> = {
    met: '✅ **MET**',
    partial: '🟡 **PARTIAL**',
    missing: '❌ **MISSING**',
    check_manually: '👀 **CHECK MANUALLY**',
};

const DOWNGRADE_NOTE: Record<
    NonNullable<RequirementVerdict['downgraded']>,
    string
> = {
    visual: 'Visual or flow requirement; check it in the preview.',
    low_confidence: 'Kody is not sure from the code alone; check it yourself.',
    not_in_diff:
        'Not found in the files Kody read; part of this PR was too large to read.',
};

export interface RenderContext {
    /** The commit a re-check ran on, shown so the reader knows what was read. */
    headSha?: string;
    /** Why this run happened, when it wasn't the first review. */
    trigger?: 'command' | 'push' | 'force' | 'accepted' | 'recheck';
    /** Earlier commits this PR was checked at, oldest first. */
    history?: CheckedCommit[];
}

/** One earlier commit and how it stood, for the comment's trail. */
export interface CheckedCommit {
    headSha: string;
    met: number;
    total: number;
    passed?: boolean;
}

/** How many earlier commits the comment lists; the Cockpit keeps the rest. */
const MAX_HISTORY = 5;

/** The PR comment for a judged outcome, in English; the caller translates. */
export function renderComment(
    outcome: Extract<BusinessValidationOutcome, { kind: 'validated' }>,
    context: RenderContext = {},
): string {
    const sections = outcome.checks.map((check) =>
        renderTaskSection(check, context),
    );
    for (const task of outcome.thinTasks) {
        sections.push(
            `**${taskTitle(task.id, task.title, task.url)}** has too little in it to check against. Add acceptance criteria and comment \`${RERUN_COMMAND}\`.${unreadNote(task)}`,
        );
    }
    for (const item of outcome.notJudged ?? []) {
        sections.push(notJudgedText(item));
    }
    // Said first: a checked task's "All requirements met" below is not the
    // PR's whole answer while another wasn't checked (#2747).
    const unchecked = uncheckedTasks(outcome);
    return [
        '## Kody · Business Logic',
        '',
        ...(unchecked.length
            ? [
                  `> ⚠️ Not every task was checked: ${unchecked.map((t) => `**${t.id}**`).join(', ')} ${unchecked.length > 1 ? "weren't" : "wasn't"}, so this PR isn't confirmed against ${unchecked.length > 1 ? 'them' : 'it'}. Why is below.`,
                  '',
              ]
            : []),
        sections.join('\n\n---\n\n'),
        '',
        ...unreadLine(outcome.unseenFiles),
        ...historyLine(context.history),
        `<sub>Disagree with a line? Reply here and mention @kody. Fixed it? Comment \`${RERUN_COMMAND}\` and this comment is updated.</sub>`,
    ].join('\n');
}

/**
 * Why a judge that ran out of time left `what` unchecked, naming the model
 * and the limit, and where to pick a faster one (#2747).
 */
export function judgeTimeoutText(
    { model, seconds, overridden }: JudgeTimeout,
    what: string,
): string {
    if (!model) {
        return `The model that checks business logic didn't answer within ${seconds} seconds, so ${what}. This is usually temporary: run \`${RERUN_COMMAND}\` to check it again.`;
    }
    if (overridden) {
        return `\`${model}\`, the model this repository's (or directory's) code review settings use, didn't answer within ${seconds} seconds, so ${what}. That model wins over Routing, so pick a faster one in the repository's (or directory's) code review settings. Then run \`${RERUN_COMMAND}\`.`;
    }
    return `\`${model}\`, the model that checks business logic, didn't answer within ${seconds} seconds, so ${what}. The same model will likely run out of time again: pick a faster model for Business Rules in the code review settings (Routing). Then run \`${RERUN_COMMAND}\`.`;
}

/** A task of the PR the judge returned nothing for, while others were checked. */
export function notJudgedText({ task, timeout }: NotJudgedTask): string {
    const title = `**${taskTitle(task.id, task.title, task.url)}**`;
    return timeout
        ? `${title}: ${judgeTimeoutText(timeout, "this task wasn't checked against the PR")}`
        : `${title} wasn't checked: the model's answer couldn't be used. Run \`${RERUN_COMMAND}\` to check it again.`;
}

/**
 * For a task too thin to check: the documents Kody didn't read, where its
 * acceptance criteria may be (#2724).
 */
export function unreadNote(task: Pick<Task, 'unreadDocuments'>): string {
    return task.unreadDocuments?.length
        ? ` Kody didn't read ${task.unreadDocuments.map(codeSpan).join('; ')}: if the criteria are there, move them into the task.`
        : '';
}

/** Most files the comment names as not read; the rest are counted. */
const MAX_UNREAD_NAMED = 5;

/**
 * The files of this PR the judge could not read with the rest. The comment
 * said nothing of them, and a requirement found in one later read as code
 * outside the PR (#2233 QA).
 */
function unreadLine(unseenFiles: string[] | undefined): string[] {
    const files = unseenFiles ?? [];
    if (!files.length) {
        return [];
    }
    const named = files
        .slice(0, MAX_UNREAD_NAMED)
        .map((file) => (file === REST_OF_THE_DIFF ? file : `\`${file}\``));
    const more =
        files.length > MAX_UNREAD_NAMED
            ? ` and ${files.length - MAX_UNREAD_NAMED} more`
            : '';
    return [
        `<sub>Too large to read with the rest of this PR: ${named.join(', ')}${more}.</sub>`,
        '',
    ];
}

function historyLine(history: CheckedCommit[] | undefined): string[] {
    const shown = (history ?? []).slice(-MAX_HISTORY);
    if (!shown.length) {
        return [];
    }
    const steps = shown.map(
        (c) =>
            `\`${c.headSha.slice(0, 7)}\` ${c.met}/${c.total} met${
                c.passed === false ? ' ✗' : c.passed ? ' ✓' : ''
            }`,
    );
    return [`<sub>Earlier checks: ${steps.join(' → ')}</sub>`, ''];
}

function renderTaskSection(check: TaskCheck, context: RenderContext): string {
    const { task, verdict } = check;
    const lines: string[] = [
        `**${taskTitle(task.id, task.title, task.url)}**`,
        headline(check),
    ];
    const meta = [`Task read ${formatDate(check.readAt)}`];
    if (context.headSha) {
        const on = `\`${context.headSha.slice(0, 7)}\``;
        meta.push(
            context.trigger === 'command'
                ? `re-checked on request at ${on}`
                : context.trigger === 'push'
                  ? `re-checked after the push of ${on}`
                  : context.trigger === 'recheck'
                    ? `re-checked at ${on} once the task tracker answered again`
                    : `at ${on}`,
        );
    }
    lines.push(`<sub>${meta.join(' · ')}</sub>`, '');

    // A met task needs no table of green rows: only what to look at by hand
    // is listed. Plain markdown, so it reads the same on every platform.
    const requirements = verdict.requirements ?? [];
    const blockers = countBlockers(verdict);
    const allMet =
        requirements.length > 0 &&
        !blockers.missing &&
        !blockers.partial &&
        !blockers.notInTask;
    const rows = [
        ...requirements
            .filter((r) => !allMet || r.state !== 'met' || r.accepted)
            .map(requirementRow),
        ...(verdict.outOfScope ?? []).map((change) =>
            outOfScopeRow(change, task.id),
        ),
    ];
    if (allMet) {
        const met = requirements.filter((r) => r.state === 'met');
        const labels = labelCounts(requirements);
        lines.push(
            `✅ ${met.length} of ${requirements.length} met: ${metNames(
                met,
                labels,
            ).join(', ')}`,
        );
        if (rows.length) {
            lines.push('');
        }
    }
    if (rows.length) {
        lines.push('| | Requirement | In this PR |', '|---|---|---|', ...rows);
    } else if (!allMet && verdict.summary) {
        // A model that answered in prose: show what it said.
        lines.push(verdict.summary);
    }
    if (task.unreadDocuments?.length) {
        lines.push(
            '',
            `> ⚠️ Coverage incomplete: not read, so not checked: ${task.unreadDocuments.map(codeSpan).join('; ')}. Requirements in them may be missing from this PR.`,
        );
    }
    if (verdict.scopeMismatch) {
        lines.push(
            '',
            `> This PR seems to work on something other than ${task.id}. If it belongs to another task, reference that one instead.`,
        );
    }
    if (check.reference?.intent === 'part_of') {
        lines.push(
            '',
            `> This PR says it is part of ${task.id}: what's missing is listed, but not as something to fix here.`,
        );
    }
    return lines.join('\n');
}

function headline(check: TaskCheck): string {
    const blockers = countBlockers(check.verdict);
    const manual = (check.verdict.requirements ?? []).filter(
        (r) => r.state === 'check_manually',
    ).length;
    // Only MISSING is left to fix; a "part of" PR delivers a slice, so
    // nothing is.
    const toFix = check.reference?.intent !== 'part_of';
    const found = [
        {
            n: blockers.missing,
            text: plural(blockers.missing, 'missing requirement'),
            blocks: toFix,
        },
        {
            n: blockers.partial,
            text: `${blockers.partial} partial`,
            blocks: false,
        },
        { n: manual, text: `${manual} to check manually`, blocks: false },
        {
            n: blockers.notInTask,
            text: plural(
                blockers.notInTask,
                'change not in the task',
                'changes not in the task',
            ),
            blocks: false,
        },
    ].filter((f) => f.n);

    if (!blockers.missing && !blockers.partial && !blockers.notInTask) {
        // Met only as far as Kody read: not every document of the task (#2724).
        const met = check.task.unreadDocuments?.length
            ? 'All requirements read are met · coverage incomplete'
            : 'All requirements met';
        return manual ? `${met} · ${manual} to check manually` : met;
    }
    const toMerge = found.filter((f) => f.blocks).map((f) => f.text);
    const rest = found.filter((f) => !f.blocks).map((f) => f.text);
    if (check.passed || !toMerge.length) {
        return found.map((f) => f.text).join(' · ');
    }
    return rest.length
        ? `To fix: ${toMerge.join(' · ')} · also open: ${rest.join(' · ')}`
        : `To fix: ${toMerge.join(' · ')}`;
}

/**
 * AC #N is an acceptance-criterion label, not a GitHub issue/PR number.
 * Historical validation records retain their original source strings.
 */
function displayRequirementSource(source: string): string {
    const normalized = source.trim();
    // `AC #1`, `AC#1`, `AC-1`, `AC1` and `AC01` all name criterion 1: the
    // model writes the source freely, and two spellings read as two rows.
    // One digit run, its zeros stripped after: `0*(\d+)` backtracks
    // polynomially on `AC000…x` (CodeQL).
    const criterion = /^AC[\s#-]*(\d+)$/i.exec(normalized);
    if (!criterion) {
        return normalized;
    }
    const number = criterion[1].replace(/^0+(?=\d)/, '');
    return `AC${number.padStart(2, '0')}`;
}

function requirementRow(requirement: RequirementVerdict): string {
    const label = requirement.accepted
        ? `☑️ **${requirement.state.toUpperCase().replace('_', ' ')} · ACCEPTED**`
        : STATE_LABEL[requirement.state];
    const detail: string[] = [];
    if (requirement.accepted) {
        detail.push(acceptanceText(requirement.accepted));
    } else {
        if (requirement.evidence.length) {
            detail.push(locations(requirement.evidence));
        }
        if (requirement.note) {
            detail.push(requirement.note);
        }
        if (requirement.downgraded) {
            detail.push(`_${DOWNGRADE_NOTE[requirement.downgraded]}_`);
        }
        if (
            requirement.action &&
            (requirement.state === 'missing' || requirement.state === 'partial')
        ) {
            detail.push(`**Do:** ${requirement.action}`);
        }
        if (
            requirement.previousState &&
            requirement.previousState !== requirement.state
        ) {
            detail.push(`_was ${requirement.previousState.replace('_', ' ')}_`);
        }
        if (requirement.foundOutsideDiff) {
            detail.push("_already in the code, outside this PR's diff_");
        }
    }
    const name = requirement.source
        ? `${requirement.requirement} <sub>${displayRequirementSource(requirement.source)}</sub>`
        : requirement.requirement;
    return `| ${label} | ${cell(name)} | ${cell(detail.join(' · '))} |`;
}

function outOfScopeRow(change: OutOfScopeChange, taskId: string): string {
    const label = change.accepted
        ? '☑️ **NOT IN TASK · ACCEPTED**'
        : '➕ **NOT IN TASK**';
    const detail = change.accepted
        ? [acceptanceText(change.accepted)]
        : [
              change.evidence.length ? locations(change.evidence) : '',
              `${taskId} doesn't ask for it.`,
              change.action ??
                  'Revert it, or reference the task that asks for it.',
          ].filter(Boolean);
    return `| ${label} | ${cell(change.change)} | ${cell(detail.join(' · '))} |`;
}

function acceptanceText(accepted: NonNullable<RequirementVerdict['accepted']>) {
    return [
        `Accepted by @${accepted.by}`,
        accepted.movedTo ? `moved to ${accepted.movedTo}` : '',
        accepted.reason ?? '',
    ]
        .filter(Boolean)
        .join(' · ');
}

function locations(evidence: CodeLocation[]): string {
    return evidence
        .slice(0, 3)
        .map((l) => `\`${location(l)}\``)
        .join(', ');
}

/** `src/export.ts:47`: a place in the code, as the comment and the PR page show it. */
export function location(l: CodeLocation): string {
    return `${l.file}${l.line ? `:${l.line}` : ''}`;
}

function taskTitle(id: string, title?: string, url?: string): string {
    const text = title ? `${id} · ${title}` : id;
    return url ? `[${escapeLinkText(text)}](${url})` : text;
}

function cell(text: string): string {
    return text
        .replace(/\\/g, '\\\\')
        .replace(/\|/g, '\\|')
        .replace(/\r?\n+/g, ' ')
        .trim();
}

/**
 * Untrusted text (a tracker's document title) as one inline code span: no
 * Markdown, mention or issue link inside it, and no line break to leave it.
 */
function codeSpan(text: string): string {
    const flat = text.replace(/[\r\n\v\f\u0085\u2028\u2029]+/g, ' ');
    const longest = Math.max(
        0,
        ...(flat.match(/`+/g) ?? []).map((run) => run.length),
    );
    const fence = '`'.repeat(longest + 1);
    const pad = flat.startsWith('`') || flat.endsWith('`') ? ' ' : '';
    return `${fence}${pad}${flat}${pad}${fence}`;
}

function escapeLinkText(text: string): string {
    return text.replace(/[\\[\]]/g, '\\$&');
}

function plural(count: number, one: string, many = `${one}s`): string {
    return `${count} ${count === 1 ? one : many}`;
}

function formatDate(iso: string): string {
    const date = new Date(iso);
    return Number.isNaN(date.getTime())
        ? iso
        : `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** What the CLI prints: one line per requirement, as a coding agent reads it (UC-41). */
export function renderCliText(outcome: BusinessValidationOutcome): string {
    if (outcome.kind !== 'validated') {
        return outcome.message;
    }
    const lines: string[] = [];
    for (const check of outcome.checks) {
        lines.push(cliTaskLine(check.task));
        for (const r of check.verdict.requirements ?? []) {
            const where = r.evidence.length
                ? ` ${r.evidence.map(location).join(', ')}`
                : '';
            const why = r.note ? ` — ${r.note}` : '';
            const fix =
                r.action && (r.state === 'missing' || r.state === 'partial')
                    ? ` → ${r.action}`
                    : '';
            lines.push(
                `  ${r.state.toUpperCase().replace('_', ' ').padEnd(14)} ${r.source ? `${displayRequirementSource(r.source)} ` : ''}${r.requirement}${where}${why}${fix}`,
            );
        }
        for (const c of check.verdict.outOfScope ?? []) {
            const where = c.evidence.length
                ? ` ${c.evidence.map(location).join(', ')}`
                : '';
            lines.push(`  ${'NOT IN TASK'.padEnd(14)} ${c.change}${where}`);
        }
        // Not read, so not checked: a coding agent must not take the rest
        // as the whole task (#2724).
        for (const doc of check.task.unreadDocuments ?? []) {
            lines.push(`  ${'NOT READ'.padEnd(14)} ${doc}`);
        }
    }
    for (const task of outcome.thinTasks) {
        lines.push(
            cliTaskLine(task),
            `  ${'TOO THIN'.padEnd(14)} no acceptance criteria to check against`,
            ...(task.unreadDocuments ?? []).map(
                (doc) => `  ${'NOT READ'.padEnd(14)} ${doc}`,
            ),
        );
    }
    for (const { task, timeout } of outcome.notJudged ?? []) {
        lines.push(
            cliTaskLine(task),
            `  ${'NOT CHECKED'.padEnd(14)} ${
                timeout
                    ? `${timeout.model ?? 'the model'} didn't answer within ${timeout.seconds} seconds`
                    : "the model's answer couldn't be used"
            }`,
        );
    }
    lines.push(
        '',
        `status: ${!outcome.passed ? 'issues_found' : notFullyChecked(outcome) ? 'incomplete' : 'compliant'} (--format json for the full verdict)`,
    );
    return lines.join('\n');
}

function cliTaskLine(task: Task): string {
    return `${task.id}${task.title ? ` · ${task.title}` : ''} (${task.tracker})`;
}

/** The label a requirement shows (`AC #1` and `AC01` both read AC01), if any. */
function shownLabel(requirement: RequirementVerdict): string | undefined {
    return requirement.source?.trim()
        ? displayRequirementSource(requirement.source)
        : undefined;
}

/** How many rows show each label, counted once per task. */
function labelCounts(requirements: RequirementVerdict[]): Map<string, number> {
    const counts = new Map<string, number>();
    for (const requirement of requirements) {
        const label = shownLabel(requirement);
        if (label) {
            counts.set(label, (counts.get(label) ?? 0) + 1);
        }
    }
    return counts;
}

/**
 * A met requirement in the one-line summary: its label (`AC02`) when that
 * names only it, compared as shown, else its own words, so "Parent" never
 * stands for a row.
 */
function metLabel(
    requirement: RequirementVerdict,
    labels: Map<string, number>,
): string {
    const label = shownLabel(requirement);
    if (label && label !== 'Parent' && labels.get(label) === 1) {
        return label;
    }
    const text = requirement.requirement.trim();
    return text.length > 60 ? `${sliceWhole(text, 57)}…` : text;
}

/**
 * The met rows' names, each once: two requirements whose shortened words read
 * the same (BDD criteria share a long "Given …" prefix) are named from where
 * their words differ. Each is shown from its furthest first difference with
 * any twin, so it parts from all of them; a name still shared then gets its
 * place among the twins.
 */
function metNames(
    met: RequirementVerdict[],
    labels: Map<string, number>,
): string[] {
    const names = met.map((r) => metLabel(r, labels));
    const byName = new Map<string, RequirementVerdict[]>();
    names.forEach((name, i) => {
        byName.set(name, [...(byName.get(name) ?? []), met[i]]);
    });
    const shown = names.map((name, i) => {
        const twins = byName.get(name)!;
        if (twins.length < 2) {
            return name;
        }
        const text = met[i].requirement.trim();
        const others = twins
            .map((r) => r.requirement.trim())
            .filter((other) => other !== text);
        if (!others.length) {
            return name;
        }
        const differsAt = Math.max(
            ...others.map((other) => {
                let at = 0;
                while (at < text.length && text[at] === other[at]) at++;
                return at;
            }),
        );
        let from = Math.max(0, differsAt - 20);
        const first = text.charCodeAt(from);
        if (from > 0 && first >= 0xdc00 && first <= 0xdfff) from -= 1;
        const part = text.slice(from);
        return `${from > 0 ? '…' : ''}${
            part.length > 57 ? `${sliceWhole(part, 57)}…` : part
        }`;
    });
    const times = new Map<string, number>();
    shown.forEach((name) => times.set(name, (times.get(name) ?? 0) + 1));
    const seen = new Map<string, number>();
    return shown.map((name) => {
        if (times.get(name)! < 2) {
            return name;
        }
        const nth = (seen.get(name) ?? 0) + 1;
        seen.set(name, nth);
        return `${name} (${nth})`;
    });
}
