import { createLogger } from '@libs/core/log/logger';
import { Inject, Injectable, Optional } from '@nestjs/common';

import { isBotUser } from '@libs/common/utils/bot-user';
import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import {
    IUsersService,
    USER_SERVICE_TOKEN,
} from '@libs/identity/domain/user/contracts/user.service.contract';

import {
    GIT_PEOPLE_TOKEN,
    type GitPeople,
} from '../domain/contracts/git-people.contract';
import { NotificationRecipient } from '../domain/recipient';

export interface PrAuthorRef {
    /** The account's id on the platform. */
    id?: string | number | null;
    /** Platform username/login. Used for bot filtering. */
    login?: string | null;
    /** Email when the platform provides it. */
    email?: string | null;
}

/**
 * Resolves a PR author into a notification recipient.
 *
 * Returns null when:
 *  - the author is a bot (dependabot/renovate/etc.),
 *  - or no active member of the org has their Git account or their email.
 *
 * The "skip if no matching user" semantics are deliberate: PR-related
 * notifications target our product's users; external contributors don't
 * expect product email from us and aren't reachable via the in-app
 * channel anyway. Callers that get `null` should simply skip the emit.
 */
@Injectable()
export class PrAuthorRecipientResolver {
    private readonly logger = createLogger(PrAuthorRecipientResolver.name);

    constructor(
        @Inject(USER_SERVICE_TOKEN)
        private readonly usersService: IUsersService,
        // Absent where chat is not loaded (webhooks).
        @Optional()
        @Inject(GIT_PEOPLE_TOKEN)
        private readonly gitPeople?: GitPeople,
    ) {}

    async resolve(
        author: PrAuthorRef,
        organizationId: string,
    ): Promise<NotificationRecipient | null> {
        if (isBotUser(author?.login)) return null;

        const userId = await this.memberWithAccount(author, organizationId);
        if (!userId && !author?.email) return null;

        const users = await this.usersService.find(
            {
                ...(userId ? { uuid: userId } : { email: author.email }),
                organization: { uuid: organizationId },
            },
            [STATUS.ACTIVE],
        );
        if (!users?.length) {
            this.logger.debug({
                message:
                    'PR author has no matching internal user — skipping notification',
                context: PrAuthorRecipientResolver.name,
                metadata: {
                    authorEmail: author.email,
                    authorLogin: author.login,
                    organizationId,
                },
            });
            return null;
        }

        return { kind: 'user', userId: users[0].uuid };
    }
    /** Not knowing the account never costs the notice: the email is left. */
    private async memberWithAccount(
        author: PrAuthorRef,
        organizationId: string,
    ): Promise<string | null> {
        if (!author?.id || !this.gitPeople) return null;
        try {
            return await this.gitPeople.memberWith(
                organizationId,
                String(author.id).replace(/[{}]/g, ''),
            );
        } catch (error) {
            this.logger.warn({
                message: 'Could not look for the member with a Git account',
                context: PrAuthorRecipientResolver.name,
                error,
                metadata: { organizationId },
            });
            return null;
        }
    }
}
