import { Injectable } from '@nestjs/common';

import { BusinessValidationService } from '@libs/agents/business-validation/business-validation.service';
import type { BusinessValidationRequest } from '@libs/agents/business-validation/business-validation.types';
import { requirementKey } from '@libs/agents/business-validation/carry-over';
import { taskPasses } from '@libs/agents/business-validation/check-policy';
import type { OpenFinding } from '@libs/agents/business-validation/judge/reply-classifier';
import type {
    Acceptance,
    RequirementVerdict,
} from '@libs/agents/business-validation/judge/validation.types';
import { deriveStatus } from '@libs/agents/business-validation/judge/validation-verdict';
import {
    RERUN_COMMAND,
    uncheckedTasks,
    unreadByTask,
} from '@libs/agents/business-validation/render';
import { outcomeFromRun } from '@libs/agents/business-validation/runs/run-mapping';
import type { RunTask } from '@libs/agents/business-validation/runs/validation-run.model';
import { extractTaskReferences } from '@libs/agents/business-validation/task-references';
import {
    type ValidationRunRecord,
    ValidationRunRepository,
} from '@libs/agents/business-validation/runs/validation-run.repository';
import { createLogger } from '@libs/core/log/logger';

import { BusinessLogicPublisher } from './business-logic-publisher.service';

export interface BusinessLogicReplyInput {
    request: Omit<BusinessValidationRequest, 'door'>;
    message: string;
    sender: {
        login: string;
        /**
         * Whether the sender can write to the repository: GitHub's
         * `author_association`, elsewhere membership of the organization the
         * platform lists. Unknown only when nothing could be asked.
         */
        canWrite?: boolean;
        /** The sender opened the pull request. */
        isAuthor?: boolean;
        /**
         * `canWrite` and `isAuthor`, asked only when a reply accepts: the
         * platform call is not made for every Kody mention.
         */
        access?: () => Promise<{ canWrite?: boolean; isAuthor?: boolean }>;
    };
    /**
     * The thread the comment was posted in, where the platform has threads
     * (a GitLab discussion, an Azure thread, a Bitbucket parent comment).
     */
    threadId?: string;
}

export type BusinessLogicReplyResult =
    { handled: false } | { handled: true; reply: string };

interface Located {
    finding: OpenFinding;
    task: RunTask;
    requirement?: RequirementVerdict;
    changeIndex?: number;
}

/**
 * Replies to the Business Logic comment that decide something:
 *
 * - someone on the team waives a finding, e.g. "moved to SAA-102" (UC-37).
 *   The comment records who; on GitHub only people with write access may;
 * - the author says the code already covers it (UC-38). Kody re-checks with
 *   what they pointed at, then keeps or changes the state and says why.
 *
 * Anything else, questions included, is not handled here.
 */
@Injectable()
export class BusinessLogicReplies {
    private readonly logger = createLogger(BusinessLogicReplies.name);

    constructor(
        private readonly businessValidationService: BusinessValidationService,
        private readonly publisher: BusinessLogicPublisher,
        private readonly runs: ValidationRunRepository,
    ) {}

    async handle(
        input: BusinessLogicReplyInput,
    ): Promise<BusinessLogicReplyResult> {
        const { request } = input;
        if (!request.repository || !request.pullRequest) {
            return { handled: false };
        }
        const run = await this.runs
            .latestForPullRequest({
                organizationId: request.organizationAndTeamData.organizationId,
                repositoryId: request.repository.id,
                pullRequestNumber: request.pullRequest.number,
                outcome: 'validated',
            })
            .catch(() => undefined);
        if (!run?.comment) {
            return { handled: false };
        }
        const open = openFindings(run);
        if (!open.length || !answersTheComment(input, run, open)) {
            // A question for the chat: no classifier call, no re-check.
            return { handled: false };
        }

        const intent = await this.businessValidationService.classifyReply(
            request.organizationAndTeamData,
            input.message,
            open.map((o) => o.finding),
        );
        if (intent.intent === 'other') {
            return { handled: false };
        }
        const chosen = open.filter((o) =>
            intent.findings.includes(o.finding.index),
        );

        try {
            if (intent.intent === 'accept') {
                return await this.accept(input, run, chosen, intent);
            }
            return await this.dispute(input, run, chosen, intent);
        } catch (error) {
            this.logger.warn({
                message:
                    'Could not apply a reply to the business logic comment',
                context: BusinessLogicReplies.name,
                error,
                metadata: {
                    organizationId:
                        request.organizationAndTeamData.organizationId,
                    prNumber: request.pullRequest.number,
                },
            });
            return { handled: false };
        }
    }

    private async accept(
        input: BusinessLogicReplyInput,
        run: ValidationRunRecord,
        chosen: Located[],
        intent: { movedTo?: string; reason?: string },
    ): Promise<BusinessLogicReplyResult> {
        const { request } = input;
        const say = (text: string) =>
            this.businessValidationService.inTeamLanguage(
                request.organizationAndTeamData,
                text,
            );
        let sender: Pick<
            BusinessLogicReplyInput['sender'],
            'canWrite' | 'isAuthor'
        >;
        try {
            sender = {
                ...input.sender,
                ...(await input.sender.access?.()),
            };
        } catch (error) {
            // Unverified is not allowed: nothing is accepted on a failed lookup.
            this.logger.error({
                message:
                    'Could not verify who replied to the business logic comment',
                context: BusinessLogicReplies.name,
                error,
                metadata: {
                    organizationId:
                        request.organizationAndTeamData.organizationId,
                    teamId: request.organizationAndTeamData.teamId,
                    repositoryId: request.repository?.id,
                    prNumber: request.pullRequest.number,
                },
            });
            return {
                handled: true,
                reply: await say(
                    `I couldn't check your access to the repository, so nothing was accepted. Reply again in a moment.`,
                ),
            };
        }
        // With the comment as the only signal, a PR must not clear itself:
        // the author disputes, someone else accepts.
        if (sender.isAuthor) {
            return {
                handled: true,
                reply: await say(
                    `The pull request's author can't accept its own requirements: ask a reviewer to. If the code already covers it, say where and I'll re-check.`,
                ),
            };
        }
        // A drive-by commenter without write access can't either.
        if (sender.canWrite === false) {
            return {
                handled: true,
                reply: await say(
                    `Only someone with write access to the repository can accept a requirement. If the code already covers it, say where and I'll re-check; or comment \`@kody -v business-logic\` after a fix.`,
                ),
            };
        }

        const { settings } = await this.publisher.configFor(
            request.organizationAndTeamData,
            request.repository!.id,
            prScope(request),
        );
        if (intent.movedTo) {
            const exists = await this.businessValidationService.tryRead(
                request.organizationAndTeamData,
                intent.movedTo,
                settings,
            );
            if (exists.status !== 'found') {
                return {
                    handled: true,
                    reply: await say(
                        `I couldn't find ${intent.movedTo} in the task tracker, so nothing was accepted. Check the id and reply again.`,
                    ),
                };
            }
        }

        const acceptance: Acceptance = {
            by: input.sender.login,
            ...(intent.reason ? { reason: intent.reason } : {}),
            ...(intent.movedTo ? { movedTo: intent.movedTo } : {}),
            at: new Date().toISOString(),
        };
        const tasks = run.tasks.map((task) => {
            const mine = chosen.filter((c) => c.task.id === task.id);
            if (!mine.length) {
                return task;
            }
            const requirements = task.requirements.map((r) =>
                mine.some((c) => c.requirement === r)
                    ? { ...r, accepted: acceptance }
                    : r,
            );
            const outOfScope = task.outOfScope.map((c, i) =>
                mine.some((m) => m.changeIndex === i)
                    ? { ...c, accepted: acceptance }
                    : c,
            );
            const verdict = {
                needsMoreInfo: false,
                summary: '',
                requirements,
                outOfScope,
                scopeMismatch: task.scopeMismatch,
                ...deriveStatus({
                    requirements,
                    outOfScope,
                    scopeMismatch: task.scopeMismatch,
                }),
            };
            return {
                ...task,
                requirements,
                outOfScope,
                passed: taskPasses(verdict, task.intent),
            };
        });

        const outcome = outcomeFromRun(tasks, run);
        const published = await this.publisher.publish({
            request: { ...request, door: 'command' },
            result: {
                outcome,
                // The run it answers, read again: the next re-check is
                // compared with this one (#2423).
                references: run.references as never,
                attempts: run.attempts as never,
                trackers: run.trackers,
            },
            settings,
            trigger: 'accepted',
            headSha: run.headSha,
        });
        const accepted = chosen.map((c) => `“${c.finding.text}”`).join(', ');
        const { outcome: after } = published;
        const passed = after.kind === 'validated' && after.passed;
        // A task Kody never checked is still open, whatever was accepted
        // (#2724, #2747): too thin needs criteria, not judged needs a re-run.
        const thin = new Set(
            after.kind === 'validated' ? after.thinTasks.map((t) => t.id) : [],
        );
        const unchecked = uncheckedTasks(after).map((t) => t.id);
        const names = (ids: string[]) =>
            ids.map((id) => `**${id}**`).join(', ');
        const notJudged = unchecked.filter((id) => !thin.has(id));
        const unread = unreadByTask(after);
        return {
            handled: true,
            reply: await say(
                [
                    `Got it.${intent.movedTo ? ` ${intent.movedTo} exists,` : ''} I marked ${accepted} as accepted by @${input.sender.login} and updated the table above.`,
                    !passed
                        ? 'Other requirements are still listed to merge.'
                        : unchecked.length || unread.length
                          ? ''
                          : 'Nothing is left to merge. This decision is recorded on the PR.',
                    // Not read, so not checked: never "nothing left" (#2724).
                    ...unread.map(
                        (u) =>
                            `**${u.id}** isn't fully checked: Kody didn't read ${u.documents.map((d) => `\`${d.replace(/`/g, "'")}\``).join('; ')}, so requirements in ${u.documents.length > 1 ? 'them' : 'it'} may be missing from this PR.`,
                    ),
                    thin.size
                        ? `${names([...thin])} ${thin.size > 1 ? 'have' : 'has'} no acceptance criteria Kody could read: add them, then comment \`${RERUN_COMMAND}\`.`
                        : '',
                    notJudged.length
                        ? `${names(notJudged)} ${notJudged.length > 1 ? "weren't" : "wasn't"} checked yet: comment \`${RERUN_COMMAND}\` to check ${notJudged.length > 1 ? 'them' : 'it'}.`
                        : '',
                ]
                    .filter(Boolean)
                    .join(' '),
            ),
        };
    }

    private async dispute(
        input: BusinessLogicReplyInput,
        run: ValidationRunRecord,
        chosen: Located[],
        intent: { files: string[]; claim: string },
    ): Promise<BusinessLogicReplyResult> {
        const { request } = input;
        const config = await this.publisher.configFor(
            request.organizationAndTeamData,
            request.repository!.id,
            prScope(request),
        );
        const { settings } = config;
        const disputed = chosen
            .filter((c) => c.requirement)
            .map((c) => c.requirement!.requirement);
        const fullRequest: BusinessValidationRequest = {
            ...request,
            door: 'command',
            // The task(s) the comment was about, not whatever the PR says now,
            // each as a reference the parser reads back.
            taskInput: run.tasks
                .map((t) => readBack(t, settings.taskIdPattern))
                .join(' '),
            settings,
            byokModel: request.byokModel ?? config.byokModel,
            byokModelId: request.byokModelId ?? config.byokModelId,
            authorClaim: {
                claim: intent.claim || input.message,
                requirements: disputed,
                files: intent.files,
            },
        };
        const result = await this.businessValidationService.validate(
            this.publisher.withRepository(fullRequest),
        );
        if (result.outcome.kind === 'validated') {
            for (const check of result.outcome.checks) {
                for (const r of check.verdict.requirements ?? []) {
                    if (disputed.some((d) => sameText(d, r.requirement))) {
                        r.disputed =
                            r.state === 'met' ? 'overturned' : 'upheld';
                    }
                }
            }
        }
        const published = await this.publisher.publish({
            request: fullRequest,
            result,
            settings,
            trigger: 'command',
            headSha: await this.publisher.headShaOf(
                request.organizationAndTeamData,
                { id: request.repository!.id, name: request.repository!.name },
                request.pullRequest!.number,
                request.platformType,
            ),
        });

        const outcome = published.outcome;
        if (outcome.kind !== 'validated') {
            return {
                handled: true,
                reply:
                    outcome.kind === 'skipped'
                        ? outcome.message
                        : 'I re-checked, and the Business Logic comment above is updated.',
            };
        }
        const lines = outcome.checks.flatMap((check) =>
            (check.verdict.requirements ?? [])
                .filter((r) => disputed.some((d) => sameText(d, r.requirement)))
                .map((r) =>
                    r.state === 'met'
                        ? `- “${r.requirement}”: you're right, ${r.evidence[0] ? `\`${r.evidence[0].file}${r.evidence[0].line ? `:${r.evidence[0].line}` : ''}\` covers it` : 'the diff covers it'}. Marked MET.`
                        : `- “${r.requirement}”: still ${r.state.replace('_', ' ').toUpperCase()}. ${r.note ?? ''}`.trim(),
                ),
        );
        return {
            handled: true,
            reply: await this.businessValidationService.inTeamLanguage(
                request.organizationAndTeamData,
                [
                    `I re-checked${intent.files.length ? ` ${intent.files.map((f) => `\`${f}\``).join(', ')}` : ''}:`,
                    ...lines,
                    '',
                    'The Business Logic comment above is updated. If a requirement that stays open is not needed in this PR, reply saying so and why, and I will mark it accepted.',
                ].join('\n'),
            ),
        };
    }
}

/** The findings a reply can act on: open requirements and unaccepted changes, numbered. */
/**
 * Whether a comment answers the Business Logic comment, before any model is
 * asked: it is posted in that comment's thread, quotes it, or names one of
 * its findings (the task id, the state label an open finding shows in, or a
 * run of the finding's words).
 */
function answersTheComment(
    input: BusinessLogicReplyInput,
    run: ValidationRunRecord,
    open: Located[],
): boolean {
    const comment = run.comment;
    if (
        input.threadId &&
        comment &&
        [comment.threadId, comment.id]
            .filter((id) => id !== undefined && id !== null)
            .some((id) => String(id) === input.threadId)
    ) {
        return true;
    }
    const message = normalized(input.message);
    if (/^\s*>/m.test(input.message) && /business logic/i.test(input.message)) {
        return true;
    }
    return open.some(
        ({ finding }) =>
            namesId(message, normalized(finding.taskId)) ||
            namesState(input.message, finding.state) ||
            sharesWords(message, normalized(finding.text), 4),
    );
}

/**
 * The state as the comment labels it (`MISSING`, `NOT IN TASK`), in capitals
 * and as whole words: "the null check is missing" or `MISSING_FIELD` is a
 * question for the chat.
 */
function namesState(message: string, state: string): boolean {
    const label = state.toUpperCase().replace(/_/g, ' ');
    return new RegExp(
        `(?<![\\p{L}\\p{N}_])${label}(?![\\p{L}\\p{N}_])`,
        'u',
    ).test(message);
}

/** The id as a whole word: `#1` is not in `#12`, nor `KOD-1` in `KOD-10`. */
function namesId(message: string, id: string): boolean {
    if (!id) {
        return false;
    }
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(
        `(?<![\\p{L}\\p{N}#-])${escaped}(?![\\p{L}\\p{N}-])`,
        'u',
    ).test(message);
}

function normalized(text: string): string {
    return text
        .toLowerCase()
        .replace(/[^\p{L}\p{N}#-]+/gu, ' ')
        .trim();
}

/** Whether `a` holds `n` words in a row of `b`. */
function sharesWords(a: string, b: string, n: number): boolean {
    const words = b.split(' ').filter(Boolean);
    if (words.length < n) {
        return words.length > 0 && a.includes(words.join(' '));
    }
    for (let i = 0; i + n <= words.length; i++) {
        if (a.includes(words.slice(i, i + n).join(' '))) {
            return true;
        }
    }
    return false;
}

function openFindings(run: ValidationRunRecord): Located[] {
    const located: Located[] = [];
    for (const task of run.tasks) {
        for (const requirement of task.requirements) {
            if (requirement.accepted || requirement.state === 'met') {
                continue;
            }
            located.push({
                finding: {
                    index: located.length + 1,
                    taskId: task.id,
                    kind: 'requirement',
                    text: requirement.requirement,
                    state: requirement.state,
                },
                task,
                requirement,
            });
        }
        task.outOfScope.forEach((change, changeIndex) => {
            if (change.accepted) {
                return;
            }
            located.push({
                finding: {
                    index: located.length + 1,
                    taskId: task.id,
                    kind: 'not_in_task',
                    text: change.change,
                    state: 'not_in_task',
                },
                task,
                changeIndex,
            });
        });
    }
    return located;
}

/**
 * A task as `extractTaskReferences` reads it back: its link when the parser
 * knows it (a Notion page id alone is not a reference), else its id (a
 * ClickUp link is not, but `86a1b2c3d` may match the team's pattern).
 */
function readBack(task: RunTask, taskIdPattern?: string): string {
    const reads = (text: string) =>
        extractTaskReferences({ command: text }, { taskIdPattern }).length > 0;
    return task.url && reads(task.url) ? task.url : task.id;
}

function sameText(a: string, b: string): boolean {
    return requirementKey(a) === requirementKey(b);
}

/** The PR a reply is on, so its directory's settings and model apply. */
function prScope(request: Omit<BusinessValidationRequest, 'door'>) {
    return request.pullRequest && request.repository
        ? {
              number: request.pullRequest.number,
              repositoryName: request.repository.name,
              platformType: request.platformType,
          }
        : undefined;
}
