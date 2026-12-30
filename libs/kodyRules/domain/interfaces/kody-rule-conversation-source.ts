import { z } from 'zod';

import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';

const text = (max: number) => z.string().trim().min(1).max(max);

/** Only http(s): the web app renders these as links. */
export const conversationSourceUrlSchema = z
    .url({ protocol: /^https?$/ })
    .max(2048);

/**
 * Where a rule or memory Kody wrote from a pull request conversation was asked
 * for: the PR, the comment that asked and who wrote it. Set only by Kody's own
 * conversation agent; shown to whoever approves the pending item.
 */
export const kodyRuleConversationSourceSchema = z.object({
    platformType: z.enum([
        PlatformType.GITHUB,
        PlatformType.GITLAB,
        PlatformType.BITBUCKET,
        PlatformType.AZURE_REPOS,
        PlatformType.FORGEJO,
    ]),
    repository: z.object({ id: text(256), name: text(512) }),
    pullRequest: z.object({
        number: z.number().int().positive(),
        url: conversationSourceUrlSchema.optional(),
    }),
    comment: z.object({
        id: text(256),
        url: conversationSourceUrlSchema.optional(),
    }),
    requestedBy: z.object({
        login: text(256),
        name: text(256).optional(),
        id: text(256).optional(),
    }),
});

export type IKodyRuleConversationSource = z.infer<
    typeof kodyRuleConversationSourceSchema
>;
