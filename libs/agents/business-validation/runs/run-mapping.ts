import type {
    BusinessValidationOutcome,
    BusinessValidationRequest,
    BusinessValidationResult,
    NotJudgedTask,
    Task,
} from '../business-validation.types';
import { deriveStatus } from '../judge/validation-verdict';
import type { CheckedCommit } from '../render';
import { matchChanges, matchPrevious, taskTextHash } from '../carry-over';
import type { Acceptance } from '../judge/validation.types';
import type {
    RunAuthor,
    RunNotJudged,
    RunTask,
    RunThinTask,
} from './validation-run.model';
import type {
    NewValidationRun,
    ValidationRunRecord,
} from './validation-run.repository';

/** Coding agents, by what they leave in commits: author names, emails and trailers. */
const AGENTS: Array<{ name: string; pattern: RegExp }> = [
    { name: 'Claude Code', pattern: /\bclaude\b|noreply@anthropic\.com/i },
    { name: 'Codex', pattern: /\bcodex\b|openai/i },
    { name: 'Copilot agent', pattern: /copilot/i },
    { name: 'Cursor', pattern: /cursor(?:agent)?\b/i },
    { name: 'Devin', pattern: /\bdevin\b/i },
    { name: 'Gemini', pattern: /\bgemini\b|jules/i },
    { name: 'Kody', pattern: /\bkody(?:-ai)?\b/i },
];

export interface CommitInfo {
    message: string;
    authorName?: string;
    authorEmail?: string;
}

/**
 * What a coding agent leaves on the PR itself when its commits carry no
 * trailer: the line it adds to the description, or its branch prefix. Only
 * marks an agent writes, never its name in a sentence ("fixes the Claude
 * provider").
 */
const PR_MARKS: Array<{ name: string; body?: RegExp; branch?: RegExp }> = [
    {
        name: 'Claude Code',
        body: /generated with \[?claude code\b/i,
        branch: /^claude\//i,
    },
    { name: 'Codex', body: /chatgpt\.com\/codex\//i, branch: /^codex\//i },
    {
        name: 'Cursor',
        body: /cursor\.com\/(?:agents|background-agent)/i,
        branch: /^cursor\//i,
    },
    { name: 'Copilot agent', branch: /^copilot\//i },
    { name: 'Devin', body: /app\.devin\.ai\/sessions\//i, branch: /^devin\//i },
];

/**
 * Who wrote the PR's code: a coding agent when its commits are authored or
 * co-authored by one, or the PR carries an agent's mark, a person when they
 * are not, unknown with no commits.
 */
export function detectAuthor(
    commits: CommitInfo[] | undefined,
    login?: string,
    pullRequest: { body?: string; headRef?: string } = {},
): RunAuthor {
    if (!commits?.length) {
        return { kind: 'unknown', ...(login ? { login } : {}) };
    }
    for (const commit of commits) {
        const trailers = (
            commit.message.match(/^co-authored-by:.*$/gim) ?? []
        ).join('\n');
        const signature = [commit.authorName, commit.authorEmail, trailers]
            .filter(Boolean)
            .join('\n');
        const agent = AGENTS.find((a) => a.pattern.test(signature));
        if (agent) {
            return {
                kind: 'agent',
                agent: agent.name,
                ...(login ? { login } : {}),
            };
        }
    }
    const marked = PR_MARKS.find(
        (mark) =>
            (!!mark.body && mark.body.test(pullRequest.body ?? '')) ||
            (!!mark.branch && mark.branch.test(pullRequest.headRef ?? '')),
    );
    if (marked) {
        return {
            kind: 'agent',
            agent: marked.name,
            ...(login ? { login } : {}),
        };
    }
    return { kind: 'person', ...(login ? { login } : {}) };
}

export function toRunTasks(result: BusinessValidationResult): RunTask[] {
    const { outcome } = result;
    if (outcome.kind === 'validated') {
        return outcome.checks.map((check) => ({
            tracker: check.task.tracker,
            id: check.task.id,
            title: check.task.title,
            url: check.task.url,
            readAt: check.readAt,
            updatedAt: check.task.updatedAt,
            intent: check.reference?.intent,
            passed: check.passed,
            ...(check.verdict.scopeMismatch ? { scopeMismatch: true } : {}),
            requirements: check.verdict.requirements ?? [],
            outOfScope: check.verdict.outOfScope ?? [],
            textHash: check.textHash ?? taskTextHash(check.task),
            ...(check.task.unreadDocuments?.length
                ? { unreadDocuments: check.task.unreadDocuments }
                : {}),
        }));
    }
    return [];
}

/** Outcomes whose comment names the references it could not read or find. */
const NAMES_REFERENCES = new Set(['task_required', 'task_missing', 'skipped']);

/** What `sameResult` compares. */
type ResultFields = Pick<
    NewValidationRun,
    | 'outcome'
    | 'skipReason'
    | 'passed'
    | 'tasks'
    | 'unseenFiles'
    | 'attempts'
    | 'references'
    | 'headSha'
    | 'notJudged'
    | 'thinTasks'
>;

/**
 * Whether two runs reached the same result, as the author reads it (#2423):
 * the outcome, the tasks it is about and the references it looked up, the files the judge
 * could not see, and per task its verdict and scope, each requirement's state
 * and acceptance, and each out-of-scope change. A requirement is the same
 * one by the match the comment's "was missing" uses (`matchPrevious`), so a
 * re-quote in other words is not a change, and AC01 fixed while AC02 broke
 * is. The commit is left out: a new push with the same verdict is the same
 * result. It only decides how out-of-scope changes match: by their files on
 * the same commit, by their text across commits (`matchOutOfScope`).
 */
export function sameResult(
    previous: ResultFields,
    next: ResultFields,
): boolean {
    if (outlineKey(previous) !== outlineKey(next)) {
        return false;
    }
    const before = new Map(
        (previous.tasks ?? []).map((t) => [`${t.tracker}:${t.id}`, t]),
    );
    const sameCommit = !!previous.headSha && previous.headSha === next.headSha;
    return (next.tasks ?? []).every((task) => {
        const prior = before.get(`${task.tracker}:${task.id}`);
        return (
            !!prior &&
            sameTaskVerdict(prior, task, sameCommit) &&
            // What was left unread is part of the result (#2724).
            JSON.stringify(prior.unreadDocuments ?? []) ===
                JSON.stringify(task.unreadDocuments ?? [])
        );
    });
}

/** Everything but each task's requirements and out-of-scope changes. */
function outlineKey(run: ResultFields): string {
    return JSON.stringify([
        run.outcome,
        run.skipReason ?? null,
        run.passed ?? null,
        // What it looked up, not every mention the text has: a description
        // that adds "SHA-256" or "#2410" changes nothing the author reads
        // (a verdict, or a task too thin, names the tasks it read). Where the
        // comment names the references instead (none could be read, or the
        // one asked for was not found), they are the result; a stored run
        // with no lookups still has them.
        [...new Set((run.attempts ?? []).map((a) => a.reference))].sort(),
        !NAMES_REFERENCES.has(run.outcome)
            ? []
            : [
                  ...new Set(
                      (run.references ?? []).map((r) => `${r.kind}:${r.id}`),
                  ),
              ].sort(),
        (run.tasks ?? [])
            .map((t) =>
                [t.tracker, t.id, t.passed, t.scopeMismatch ?? false].join('|'),
            )
            .sort(),
        [...(run.unseenFiles ?? [])].sort(),
        // A task left unchecked is part of the result (#2747).
        (run.notJudged ?? []).map((t) => `${t.tracker}|${t.id}`).sort(),
        // So is a task too thin to check, and what Kody didn't read of it.
        (run.thinTasks ?? [])
            .map((t) =>
                [t.tracker, t.id, ...(t.unreadDocuments ?? [])].join('|'),
            )
            .sort(),
    ]);
}

/**
 * An acceptance as the comment shows it: who gave it, why and where the work
 * went. Not its time: the same acceptance carried to a re-check keeps it, and
 * none (absent) is its own value.
 */
function acceptanceKey(accepted: Acceptance | undefined): string {
    return accepted
        ? JSON.stringify([
              accepted.by,
              accepted.reason ?? null,
              accepted.movedTo ?? null,
          ])
        : 'none';
}

function sameTaskVerdict(
    before: RunTask,
    now: RunTask,
    sameCommit: boolean,
): boolean {
    const was = before.requirements ?? [];
    const is = now.requirements ?? [];
    if (was.length !== is.length) {
        return false;
    }
    const matched = matchPrevious(
        is.map((r) => r.requirement),
        was.map((r) => r.requirement),
        { similar: !!before.textHash && before.textHash === now.textHash },
    );
    const sameRequirements = is.every((r, i) => {
        const at = matched[i];
        const prior = at === undefined ? undefined : was[at];
        return (
            !!prior &&
            prior.state === r.state &&
            acceptanceKey(prior.accepted) === acceptanceKey(r.accepted)
        );
    });
    // An out-of-scope change is the same one by the match a re-check uses to
    // carry its acceptance (`matchChanges`): on one commit the judge rewords
    // it, or splits or merges it by file (QA of #2788), and the files stay.
    // Each side's changes must all be accounted for.
    const wasChanges = before.outOfScope ?? [];
    const isChanges = now.outOfScope ?? [];
    const matchedChanges = matchChanges(isChanges, wasChanges, {
        sameCommit,
    });
    const accountedFor = new Set<number>();
    const sameChanges =
        isChanges.every((c, i) => {
            const earlier = matchedChanges[i] ?? [];
            earlier.forEach((j) => accountedFor.add(j));
            return (
                earlier.length > 0 &&
                earlier.every(
                    (j) =>
                        acceptanceKey(wasChanges[j].accepted) ===
                        acceptanceKey(c.accepted),
                )
            );
        }) && accountedFor.size === wasChanges.length;
    return sameRequirements && sameChanges;
}

export function buildRun(
    request: BusinessValidationRequest,
    result: BusinessValidationResult,
    extra: {
        trigger?: string;
        headSha?: string;
        author?: RunAuthor;
        /** The first skip of the re-checks this run continues. */
        pendingSince?: Date;
        /** The preview this run posts, from "Test on a pull request". */
        previewId?: string;
    } = {},
): NewValidationRun {
    const { outcome } = result;
    return {
        organizationId: request.organizationAndTeamData.organizationId,
        teamId: request.organizationAndTeamData.teamId,
        repositoryId: request.repository?.id,
        repositoryName: request.repository?.name,
        pullRequestNumber: request.pullRequest?.number,
        ...(request.pullRequest?.title
            ? { pullRequestTitle: request.pullRequest.title }
            : {}),
        platformType: request.platformType,
        door: request.door,
        ...(extra.trigger ? { trigger: extra.trigger } : {}),
        ...(extra.headSha ? { headSha: extra.headSha } : {}),
        ...(extra.previewId ? { previewId: extra.previewId } : {}),
        outcome: outcome.kind,
        ...(outcome.kind === 'skipped' ? { skipReason: outcome.reason } : {}),
        ...(outcome.kind === 'skipped' && outcome.timeout
            ? { timeout: outcome.timeout }
            : {}),
        ...(outcome.kind === 'validated' ? { passed: outcome.passed } : {}),
        ...(outcome.kind === 'task_required' ||
        (outcome.kind === 'task_missing' && outcome.required)
            ? { passed: false }
            : {}),
        references: result.references.map((r) => ({
            kind: r.kind,
            id: r.id,
            raw: r.raw,
            source: r.source,
            intent: r.intent,
        })),
        attempts: result.attempts,
        trackers: result.trackers,
        tasks: toRunTasks(result),
        unseenFiles: outcome.kind === 'validated' ? outcome.unseenFiles : [],
        ...((outcome.kind === 'validated' ||
            outcome.kind === 'task_too_thin') &&
        outcome.notJudged?.length
            ? { notJudged: outcome.notJudged.map(toRunNotJudged) }
            : {}),
        ...(outcome.kind === 'validated' && outcome.thinTasks.length
            ? { thinTasks: outcome.thinTasks.map(toRunThinTask) }
            : {}),
        ...(extra.author ? { author: extra.author } : {}),
        // The PR is waiting on the tracker, not on its author (UC-22). A CLI
        // check never comments on the PR, so nothing re-checks it.
        ...(outcome.kind === 'skipped' &&
        outcome.reason === 'tracker_unavailable' &&
        request.pullRequest &&
        request.door !== 'cli'
            ? {
                  pendingRecheck: true,
                  pendingSince: extra.pendingSince ?? new Date(),
              }
            : {}),
    };
}

/** A validated outcome rebuilt from a recorded run, to re-render it after an acceptance. */
export function outcomeFromRun(
    tasks: RunTask[],
    {
        unseenFiles = [],
        notJudged = [],
        thinTasks = [],
    }: {
        unseenFiles?: string[];
        notJudged?: RunNotJudged[];
        thinTasks?: RunThinTask[];
    } = {},
): Extract<BusinessValidationOutcome, { kind: 'validated' }> {
    const checks = tasks.map((t) => {
        const verdict = {
            needsMoreInfo: false,
            summary: '',
            requirements: t.requirements,
            outOfScope: t.outOfScope,
            ...(t.scopeMismatch ? { scopeMismatch: true } : {}),
            ...deriveStatus({
                requirements: t.requirements,
                outOfScope: t.outOfScope,
                scopeMismatch: t.scopeMismatch,
            }),
        };
        return {
            task: {
                tracker: t.tracker,
                id: t.id,
                title: t.title,
                url: t.url,
                updatedAt: t.updatedAt,
                ...(t.unreadDocuments?.length
                    ? { unreadDocuments: t.unreadDocuments }
                    : {}),
            },
            ...(t.intent
                ? {
                      reference: {
                          kind: 'key' as const,
                          id: t.id,
                          raw: t.id,
                          source: 'title' as const,
                          intent: t.intent,
                      },
                  }
                : {}),
            verdict,
            passed: t.passed,
            readAt: t.readAt,
            ...(t.textHash ? { textHash: t.textHash } : {}),
        };
    });
    return {
        kind: 'validated',
        checks,
        thinTasks,
        passed: checks.every((c) => c.passed),
        unseenFiles,
        ...(notJudged.length
            ? {
                  notJudged: notJudged.map(({ timeout, ...task }) => ({
                      task,
                      ...(timeout ? { timeout } : {}),
                  })),
              }
            : {}),
    };
}

export function toRunThinTask(task: Task): RunThinTask {
    return {
        tracker: task.tracker,
        id: task.id,
        ...(task.title ? { title: task.title } : {}),
        ...(task.url ? { url: task.url } : {}),
        ...(task.unreadDocuments?.length
            ? { unreadDocuments: task.unreadDocuments }
            : {}),
    };
}

export function toRunNotJudged({ task, timeout }: NotJudgedTask): RunNotJudged {
    return {
        tracker: task.tracker,
        id: task.id,
        ...(task.title ? { title: task.title } : {}),
        ...(task.url ? { url: task.url } : {}),
        ...(timeout ? { timeout } : {}),
    };
}

/**
 * The commits a PR was checked at before `currentSha`, oldest first, one per
 * commit (its latest check), so the comment can show how the PR got here.
 * `runs` come newest first, as the repository returns them.
 */
export function checkedCommits(
    runs: Array<
        Pick<ValidationRunRecord, 'outcome' | 'headSha' | 'passed' | 'tasks'>
    >,
    currentSha: string | undefined,
): CheckedCommit[] {
    const seen = new Set<string>(currentSha ? [currentSha] : []);
    const commits: CheckedCommit[] = [];
    for (const run of runs) {
        if (
            run.outcome !== 'validated' ||
            !run.headSha ||
            seen.has(run.headSha)
        ) {
            continue;
        }
        seen.add(run.headSha);
        const requirements = run.tasks.flatMap((t) => t.requirements ?? []);
        if (!requirements.length) {
            continue;
        }
        commits.push({
            headSha: run.headSha,
            met: requirements.filter((r) => r.state === 'met' || r.accepted)
                .length,
            total: requirements.length,
            ...(run.passed !== undefined ? { passed: run.passed } : {}),
        });
    }
    return commits.reverse();
}
