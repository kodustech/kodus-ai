import type { Tool } from 'ai';

import type { McpRepositoryScope } from '@libs/mcp-server/auth/mcp-repository-scope';

/**
 * What of the organization a conversation may use, decided by whoever starts
 * it from who is asking. Without one the agent connects to none of the
 * organization's MCP servers: it answers from the thread and, in a PR, from
 * the PR's checkout.
 */
export interface ConversationOrganizationAccess {
    /**
     * The repositories the first-party code tools may name. Absent: every
     * repository of the organization.
     */
    repositories?: McpRepositoryScope[];
}

/** The API as the member talking to Kody can use it (`../operations`). */
export interface ConversationMemberOperations {
    tools: Record<string, Tool>;
    /** How the agent works with them, for the prompt. */
    guidance: string;
}
