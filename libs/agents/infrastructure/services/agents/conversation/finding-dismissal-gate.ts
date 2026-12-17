/**
 * Someone who cannot dismiss Kody's findings in a repository is not refused
 * an answer, only the tools that would relax the review: a memory or a Kody
 * Rule change could stop a finding from coming back, which would dismiss it
 * through the side door. The agent is not given those tools at all: a tool it
 * can see, with a description inviting it to save conventions, gets offered
 * and tried even when the prompt says it is refused.
 */
import type { Tool } from 'ai';

import type { McpToolMetadata } from '../../ai-sdk/mcp-tools';

export function withoutRelaxingTools(
    tools: Record<string, Tool>,
    metadata: Record<string, McpToolMetadata>,
): Record<string, Tool> {
    return Object.fromEntries(
        Object.entries(tools).filter(
            ([name]) => metadata[name]?.relaxesReview !== true,
        ),
    );
}
