import { Injectable } from '@nestjs/common';

import { ResendClientProvider } from '@libs/common/email/services/resend.client';

const PAGE = 100;
const MAX_PAGES = 20;

/**
 * Finds a completion email Resend accepted when our record of it was lost.
 * Resend's list has no tag filter: emails sent to the recipient since the
 * attempt are listed, then each is read to match the deletion id tag.
 */
@Injectable()
export class ResendSentEmails {
    constructor(private readonly resend: ResendClientProvider) {}

    async find(input: {
        to: string;
        since: Date;
        deletionId: string;
    }): Promise<string | undefined> {
        const client = this.resend.getClient();
        let after: string | undefined;
        for (let page = 0; page < MAX_PAGES; page++) {
            const { data, error } = await client.emails.list({
                limit: PAGE,
                ...(after ? { after } : {}),
            } as never);
            if (error) {
                throw new Error(
                    `Resend email listing failed: ${error.message}`,
                );
            }
            const items: Array<{
                id: string;
                to?: string[];
                created_at?: string;
            }> = (data as unknown as { data?: never[] })?.data ?? [];
            for (const item of items) {
                if (
                    item.created_at &&
                    new Date(item.created_at) < input.since
                ) {
                    return undefined;
                }
                const toRecipient = (item.to ?? []).some(
                    (to) => to.toLowerCase() === input.to.toLowerCase(),
                );
                if (!toRecipient) continue;
                const { data: email } = await client.emails.get(item.id);
                const tags: Array<{ name: string; value: string }> =
                    (email as unknown as { tags?: never[] })?.tags ?? [];
                if (
                    tags.some(
                        (t) =>
                            t.name === 'deletionId' &&
                            t.value === input.deletionId,
                    )
                ) {
                    return item.id;
                }
            }
            if (
                !(data as unknown as { has_more?: boolean })?.has_more ||
                !items.length
            ) {
                return undefined;
            }
            after = items[items.length - 1].id;
        }
        return undefined;
    }
}
