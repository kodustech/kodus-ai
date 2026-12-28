import type { PullRequestHead } from '../domain/ports';

/** Coding agents that open PRs under their own account; bots end in [bot]. */
const AGENT_LOGINS = /^(devin-ai-integration|copilot-swe-agent|claude|codex|cursor|sweep-ai|openhands-agent|google-labs-jules)(\[bot\])?$/i;

/** Whether the PR's author (as the Git API names it) is a bot or a coding agent. */
export const isAgentAuthor = (head: Pick<PullRequestHead, 'authorLogin' | 'authorIsBot'>): boolean => {
    const login = head.authorLogin ?? '';
    return head.authorIsBot === true || /\[bot\]$/i.test(login) || AGENT_LOGINS.test(login);
};
