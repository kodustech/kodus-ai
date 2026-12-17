import { createLogger } from '@libs/core/log/logger';
import {
    type IKodyRuleConversationSource,
    kodyRuleConversationSourceSchema,
} from '@libs/kodyRules/domain/interfaces/kody-rule-conversation-source';

import { getMcpPrincipal } from '../auth/mcp-principal';
import { CONVERSATION_SOURCE_META_KEY } from '../types/mcp-tool.interface';

const logger = createLogger('McpConversationSource');

/**
 * The conversation source a tool call carries, when Kody's own service
 * credential sent it and it parses. A team key names no source: its client
 * could name anyone as the requester.
 */
export function trustedConversationSource(
    extra: unknown,
    toolName: string,
): IKodyRuleConversationSource | undefined {
    const meta = (extra as { _meta?: Record<string, unknown> } | undefined)
        ?._meta?.[CONVERSATION_SOURCE_META_KEY];
    if (meta === undefined) return undefined;

    const principal = getMcpPrincipal(extra);
    if (principal?.kind !== 'service') {
        logger.warn({
            message: 'Ignored a conversation source not sent by Kody',
            context: 'trustedConversationSource',
            metadata: {
                tool: toolName,
                principalKind: principal?.kind,
                organizationId: principal?.organizationId,
            },
        });
        return undefined;
    }

    const parsed = kodyRuleConversationSourceSchema.safeParse(meta);
    if (!parsed.success) {
        logger.warn({
            message: 'Ignored a conversation source that does not parse',
            context: 'trustedConversationSource',
            metadata: {
                tool: toolName,
                organizationId: principal.organizationId,
                issues: parsed.error.issues.map((issue) => ({
                    path: issue.path.join('.'),
                    code: issue.code,
                })),
            },
        });
        return undefined;
    }

    return parsed.data;
}
