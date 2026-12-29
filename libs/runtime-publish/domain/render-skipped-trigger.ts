import { createHash } from 'crypto';

import { ASKED_RUNS_REACHED_REPLY } from '@libs/runtime/api/application/asked-runs';

import { code } from './render-runtime-comment';

// The product's answer on the PR when someone comments `@kody runtime` and no
// Run starts (screen 2). One line: why nothing ran, then what to do. The
// wording lives here only; the trigger names the reason, never the words.
// No line carries an id, a repository name, a platform message or a stack; the
// PR's own base branch, read from the Git API, only in a code span.

/** Where the environment's setup stands, for `environment_not_ready`; `unknown` when it could not be read. */
export type SkippedSetupState = 'setting_up' | 'blocked' | 'not_set_up' | 'unknown';

const AGAIN = 'comment `@kody proof` again';

const ENVIRONMENT_NOT_READY: Record<SkippedSetupState, string> = {
    setting_up: `Kody Proof did not run because the environment is still finishing its setup. Wait a few minutes, then ${AGAIN}.`,
    blocked: `Kody Proof did not run because the environment's setup stopped on a blocker. Fix it on the environment's page in Kodus, then ${AGAIN}.`,
    not_set_up: `Kody Proof did not run because the environment has not been set up yet. Start its setup in Kodus, then ${AGAIN}.`,
    unknown: `Kody Proof did not run because the environment is not ready. Check its setup in Kodus, then ${AGAIN}.`,
};

/**
 * The answer when the PR's base commit lacks a compose file of the recipe: the base comes from the branch the PR
 * targets, so that branch needs the file before updating this one from it helps.
 */
function basePredatesRecipeLine(baseBranch?: string): string {
    const branch = baseBranch?.trim() ? code(baseBranch) : undefined;
    return `Kody Proof did not run because this pull request's base commit predates the environment's recipe (a compose file it names is not ${branch ? `in ${branch} at that commit` : 'there'}), so the base could not boot. Once ${branch ?? 'the base branch'} has the recipe's compose files, update this branch with it, then ${AGAIN}.`;
}

/**
 * The answer when a compose file of the recipe changed on the base branch since this branch was made: the sides would
 * boot different environments, so the branch is updated with its base before anything is compared.
 */
function baseEnvironmentChangedLine(baseBranch?: string, changedFile?: string): string {
    const branch = baseBranch?.trim() ? code(baseBranch) : undefined;
    const what = changedFile?.trim() ? `${code(changedFile)}, a compose file of the environment,` : "the environment's compose files";
    return `Kody Proof did not run because ${what} changed in ${branch ?? 'the base branch'} since this branch was made, so the base and this pull request would boot different environments. Update this branch with ${branch ?? 'its base branch'}, then ${AGAIN}.`;
}

/**
 * Every reason the trigger can skip with, and its line; null keeps the PR
 * silent. A reason missing here (one added later) is silent too.
 */
export const SKIPPED_TRIGGER_REPLIES = {
    off: `Kody Proof did not run because it is off for this repository. Turn it on in the repository's Kody Proof settings in Kodus, then ${AGAIN}.`,
    environment_off: `Kody Proof did not run because it is off for the environment this repository runs in. Turn it on in the Kody Proof settings of the environment's main repository in Kodus, then ${AGAIN}.`,
    no_environment: `Kody Proof did not run because no Kody Proof environment includes this repository. Create one in Kodus, then ${AGAIN}.`,
    not_triggering: `Kody Proof did not run because this repository's environment does not run its pull requests. Turn on "Run pull requests" for this repository in the environment's settings, then ${AGAIN}.`,
    pr_not_found: `Kody Proof did not run because Kodus could not read this pull request from the Git provider. Wait a few minutes, then ${AGAIN}.`,
    pr_not_open: `Kody Proof did not run because this pull request is closed. Reopen it, then ${AGAIN}.`,
    fork_pull_requests_skipped: `Kody Proof did not run because this environment does not run pull requests from forks. A maintainer can allow them in the environment's settings in Kodus.`,
    comment_runs_per_day_reached: ASKED_RUNS_REACHED_REPLY,
    already_running: 'Kody Proof is already running on this commit. Follow it in the Kody Proof comment on this pull request.',
    // Several environments of one repository (environment-scope.ts): none is for what this PR changes, or none has the name asked.
    not_in_scope: `Kody Proof did not run because this pull request changes nothing the repository's environments cover. To run one anyway, comment \`@kody proof <environment>\` with its name from the environments page in Kodus.`,
    environment_not_found: `Kody Proof did not run because no environment of this repository has the name in the comment. Check the names on the environments page in Kodus, or comment \`@kody proof\` alone to run the environments this pull request needs.`,
    // The Git connection itself (libs/runtime/api/domain/ports.ts RepositoryAccessProblem): only an admin fixes it.
    repository_unreachable: `Kody Proof did not run because Kodus cannot reach this repository on the Git provider. An admin must reconnect it in the Git settings in Kodus, or reinstall the Kodus GitHub App if it was removed, then ${AGAIN}.`,
    git_connection_unresolved: `Kody Proof did not run because Kodus could not tell which of the organization's Git connections serves this repository. An admin must check the Git settings in Kodus, then ${AGAIN}.`,
    pat_connection: `Kody Proof did not run because this organization connects to GitHub with a personal access token, which Kody Proof cannot use. An admin must connect GitHub with the Kodus GitHub App in the Git settings in Kodus, then ${AGAIN}.`,
    // Any other ConflictException of the request builder: a repository of the environment that cannot be pinned.
    workspace_unresolved: `Kody Proof did not run because Kodus could not pin every repository of this environment to a commit. Check the environment's repositories in Kodus, then ${AGAIN}.`,
    environment_not_prepared: `Kody Proof did not run because the environment has no prepared image yet, and its setup may still be preparing one. Wait a few minutes, then ${AGAIN}, or run the environment's setup again in Kodus if it stays this way.`,
    // The base is the tip of the branch the PR targets, which is not always the default branch (a release branch, a
    // stacked PR): updating from the default branch would not move it. Named when the trigger read it (basePredatesRecipeLine).
    base_predates_recipe: basePredatesRecipeLine(),
    // A compose file the PR does not change differs between its base and head (baseEnvironmentChangedLine).
    base_environment_changed: baseEnvironmentChangedLine(),
    // Not reachable from a comment today (a comment runs on a draft and on a head that already ran); worded for when it is.
    draft: `Kody Proof did not run because this pull request is a draft. Mark it ready for review, then ${AGAIN}.`,
    already_ran_on_head: 'Kody Proof already ran on this commit. Its result is in the Kody Proof comment on this pull request.',
    // Silent: the commenter may not ask, so the PR tells a stranger nothing (not even that Kody Proof is set up here).
    commenter_not_allowed: null,
    // Silent: an event that does not parse names no PR to answer on.
    invalid_event: null,
    // Silent: `closed` events only (nothing_live, pr_still_open), or a Run cancelled with its PR; no one asked.
    nothing_live: null,
    pr_still_open: null,
    // Silent: what a PR push or open decides by the repository's rules; a comment never reads them.
    on_request_only: null,
    rule_not_matched: null,
    bot_author: null,
    new_pushes_off: null,
    // Silent: another environment of the repository was named in the comment and ran.
    environment_not_named: null,
} as const satisfies Record<string, string | null>;

export type SkippedTriggerReason = keyof typeof SKIPPED_TRIGGER_REPLIES;

/** The line for a skipped `@kody proof`, or null when the PR stays silent. */
/** Where in Kodus an answer's action is done, when Kodus's address is known (API_FRONTEND_URL). */
export interface SkippedTriggerLinks {
    /** The repository's Kody Proof settings page. */
    settings?: string;
    /** The organization's environments list. */
    environments?: string;
    /** The organization's Git integration settings. */
    git?: string;
}

/** The words of each answer that name the place in Kodus, and which link they become. */
const LINKED_PHRASE: Partial<Record<string, readonly [phrase: string, link: keyof SkippedTriggerLinks]>> = {
    off: ["the repository's Kody Proof settings in Kodus", 'settings'],
    not_triggering: ["the environment's settings", 'environments'],
    no_environment: ['Create one in Kodus', 'environments'],
    environment_off: ['Kody Proof settings', 'environments'],
    environment_not_ready: ['in Kodus', 'environments'],
    environment_not_prepared: ['in Kodus', 'environments'],
    repository_unreachable: ['the Git settings in Kodus', 'git'],
    pat_connection: ['the Git settings in Kodus', 'git'],
    git_connection_unresolved: ['the Git settings in Kodus', 'git'],
    not_in_scope: ['the environments page in Kodus', 'environments'],
    environment_not_found: ['the environments page in Kodus', 'environments'],
};

/** What the trigger read of the pull request that an answer may name. */
export interface SkippedTriggerFacts {
    /** The branch the PR targets, for `base_predates_recipe` and `base_environment_changed`. */
    baseBranch?: string;
    /** For `base_environment_changed`: the compose file that differs, as the repository names it. */
    changedFile?: string;
}

export function renderSkippedTriggerReply(reason: string, setup?: SkippedSetupState, links: SkippedTriggerLinks = {}, facts: SkippedTriggerFacts = {}): string | null {
    const line =
        reason === 'environment_not_ready'
            ? ENVIRONMENT_NOT_READY[setup ?? 'unknown']
            : reason === 'base_predates_recipe'
              ? basePredatesRecipeLine(facts.baseBranch)
              : reason === 'base_environment_changed'
                ? baseEnvironmentChangedLine(facts.baseBranch, facts.changedFile)
              : (SKIPPED_TRIGGER_REPLIES as Record<string, string | null>)[reason];
    if (!line) return null;
    const linked = LINKED_PHRASE[reason];
    const url = linked && links[linked[1]];
    // The place the action names becomes the link, so the answer stays one reason and one action.
    return guardMentions(url && line.includes(linked[0]) ? line.replace(linked[0], `[${linked[0]}](${url})`) : line);
}

/** Whether a skip reason is answered on the PR at all (before the commenter's permission is checked). */
export function isAnsweredSkip(reason: string): boolean {
    return reason === 'environment_not_ready' || !!(SKIPPED_TRIGGER_REPLIES as Record<string, string | null>)[reason];
}

/**
 * `@name` outside code would notify that account and could read as a command:
 * every mention a line carries goes in backticks.
 */
function guardMentions(line: string): string {
    return line.replace(/`[^`]*`|@[\w-]+(?:\s+(?:proof|runtime)\b)?/g, (m) => (m.startsWith('`') ? m : `\`${m}\``));
}

/** What a skipped trigger is answered once for: the PR, its head and the reason. */
export interface SkippedTriggerReplyScope {
    organizationId: string;
    repositoryId: string;
    prNumber: number;
    /** The head the trigger read; when the Git API gave none, the head the webhook saw. */
    headSha: string;
    /** The skip reason; for `environment_not_ready`, with the setup's state (`environment_not_ready:blocked`). */
    reason: string;
}

/** The idempotency key of the answer: one row of runtime_publications per PR, head and reason. */
export function skippedTriggerReplyKey(s: SkippedTriggerReplyScope): string {
    return `trigger-skip:${s.organizationId}:${s.repositoryId}:${s.prNumber}:${s.headSha}:${s.reason}`;
}

/**
 * The hidden marker of one answer, so a post whose platform answer was lost is
 * found instead of posted again. A digest of the key: no id reaches the PR.
 * Never the Run comment's marker, which the Run comment looks for.
 */
export function skippedTriggerMarker(key: string): string {
    return `<!-- kody-runtime:skipped:${createHash('sha256').update(key).digest('hex').slice(0, 24)} -->`;
}
