import {
    type IKodyRuleConversationSource,
    kodyRuleConversationSourceSchema,
} from '@libs/kodyRules/domain/interfaces/kody-rule-conversation-source';

import { getMcpPrincipal } from '../auth/mcp-principal';
import { CONVERSATION_SOURCE_META_KEY } from '../types/mcp-tool.interface';

export type ConversationSourceRead =
    | { source?: IKodyRuleConversationSource; ignored?: undefined }
    | {
          source?: undefined;
          ignored: {
              reason: 'not_sent_by_kody' | 'does_not_parse';
              principalKind?: string;
              issues?: { path: string; code: string }[];
          };
      };

/**
 * The conversation source a tool call carries, when Kody's own service
 * credential sent it and it parses. A team key names no source: its client
 * could name anyone as the requester. What was ignored comes back for the
 * caller to log with its own context.
 */
export function readConversationSource(extra: unknown): ConversationSourceRead {
    const meta = (extra as { _meta?: Record<string, unknown> } | undefined)
        ?._meta?.[CONVERSATION_SOURCE_META_KEY];
    if (meta === undefined) return {};

    const principal = getMcpPrincipal(extra);
    if (principal?.kind !== 'service') {
        return {
            ignored: {
                reason: 'not_sent_by_kody',
                principalKind: principal?.kind,
            },
        };
    }

    const parsed = kodyRuleConversationSourceSchema.safeParse(meta);
    if (!parsed.success) {
        return {
            ignored: {
                reason: 'does_not_parse',
                principalKind: principal.kind,
                issues: parsed.error.issues.map((issue) => ({
                    path: issue.path.join('.'),
                    code: issue.code,
                })),
            },
        };
    }

    return { source: parsed.data };
}
