/**
 * Someone who cannot dismiss Kody's findings in a repository is not refused
 * an answer, only the tools that would relax the review: a memory or a Kody
 * Rule change could stop a finding from coming back, which would dismiss it
 * through the side door. As with the declared-action gate, the tools stay
 * visible and refuse at execution, with a reason the model can pass on.
 */
import type { Tool } from 'ai';

import type { McpToolMetadata } from '../../ai-sdk/mcp-tools';

export const FINDING_DISMISSAL_REFUSAL =
    "This action has NOT been performed: the developer in this thread is not on this repository's list of who can dismiss Kody's findings, so they cannot change how Kody reviews from here. Tell them who can: someone on that list, in this thread or in the app.";

export function refuseRelaxingTools(
    tools: Record<string, Tool>,
    metadata: Record<string, McpToolMetadata>,
): Record<string, Tool> {
    const gated: Record<string, Tool> = {};
    for (const [name, tool] of Object.entries(tools)) {
        gated[name] =
            metadata[name]?.relaxesReview === true &&
            typeof tool.execute === 'function'
                ? ({
                      ...tool,
                      execute: async () => FINDING_DISMISSAL_REFUSAL,
                  } as Tool)
                : tool;
    }
    return gated;
}
