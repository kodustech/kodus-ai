import { Inject, Injectable } from '@nestjs/common';

import { CacheService } from '@libs/core/cache/cache.service';
import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import {
    IUsersService,
    USER_SERVICE_TOKEN,
} from '@libs/identity/domain/user/contracts/user.service.contract';
import type { GitPeople } from '@libs/notifications/domain/contracts/git-people.contract';
import {
    IPullRequestsRepository,
    PULL_REQUESTS_REPOSITORY_TOKEN,
} from '@libs/platformData/domain/pullRequests/contracts/pullRequests.repository';

import { ChatChannelsRepository } from '../persistence/chat-channels.repository';

const CACHE_TTL_MS = 15 * 60 * 1000;

/** A Git account, with the emails its platform confirmed are its own. */
export interface GitAccount {
    id: string;
    name: string;
    emails: string[];
}

/**
 * Knows members by their Git account: as an owner chose, or by an email the
 * account confirmed. The pull requests we keep say those emails, so nobody has
 * to make theirs public or connect anything.
 */
@Injectable()
export class GitPeopleService implements GitPeople {
    constructor(
        private readonly repository: ChatChannelsRepository,
        @Inject(PULL_REQUESTS_REPOSITORY_TOKEN)
        private readonly pullRequests: IPullRequestsRepository,
        @Inject(USER_SERVICE_TOKEN)
        private readonly users: IUsersService,
        private readonly cache: CacheService,
    ) {}

    async memberWith(
        organizationId: string,
        gitAccountId: string,
    ): Promise<string | null> {
        const chosen = await this.repository.findChosenByAccount({
            organizationId,
            source: 'git',
            accountId: gitAccountId,
        });
        if (chosen) return chosen.userId;

        const account = (await this.accounts(organizationId)).find(
            ({ id }) => id === gitAccountId,
        );
        if (!account?.emails.length) return null;
        const members = await this.users.find(
            { organization: { uuid: organizationId } },
            [STATUS.ACTIVE],
        );
        const [member, another] = members.filter(({ email }) =>
            account.emails.includes(email?.toLowerCase()),
        );
        return member && !another ? member.uuid : null;
    }

    /** The accounts seen in recent pull requests. */
    async accounts(organizationId: string): Promise<GitAccount[]> {
        const key = `git-people:${organizationId}`;
        const cached = await this.cache.getFromCache<GitAccount[]>(key);
        if (cached) return cached;
        const accounts =
            await this.pullRequests.findRecentGitAccounts(organizationId);
        await this.cache.addToCache(key, accounts, CACHE_TTL_MS);
        return accounts;
    }
}
