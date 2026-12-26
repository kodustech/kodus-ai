/**
 * The skips Kody explains on the PR itself (#2089). The value is stored on
 * the execution that posted the notice, so the PR is told once per reason.
 */
export enum SkipReason {
    ONLY_MERGE_COMMITS = 'only_merge_commits',
    REBASE_NO_CHANGES = 'rebase_no_changes',
    REBASE_ONLY_REMOVALS = 'rebase_only_removals',
    PROVIDER_RATE_LIMITED = 'provider_rate_limited',
    CHANGES_UNREADABLE = 'changes_unreadable',
    NO_FILES_CHANGED = 'no_files_changed',
    NO_CHANGED_FILES_IN_PR = 'no_changed_files_in_pr',
    ALL_FILES_IGNORED = 'all_files_ignored',
    TOO_MANY_FILES = 'too_many_files',
    DRAFT = 'draft',
    TITLE_IGNORED = 'title_ignored',
    BRANCH_MISMATCH = 'branch_mismatch',
    MANUAL_CADENCE = 'manual_cadence',
}

const SKIP_REASONS = new Set<string>(Object.values(SkipReason));

export const isSkipReason = (value: unknown): value is SkipReason =>
    typeof value === 'string' && SKIP_REASONS.has(value);

/** The most files one review reads (main review and custom agents together). */
export const MAX_REVIEW_FILES = 2000;
