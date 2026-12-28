import {
    ConflictException,
    Inject,
    Injectable,
    NotFoundException,
} from '@nestjs/common';

import { CacheService } from '@libs/core/cache/cache.service';
import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { createLogger } from '@libs/core/log/logger';
import {
    IUsersService,
    USER_SERVICE_TOKEN,
} from '@libs/identity/domain/user/contracts/user.service.contract';
import { GetTeamMembersUseCase } from '@libs/organization/application/use-cases/teamMembers/get-team-members.use-case';
import { GetCodeManagementMemberListUseCase } from '@libs/platform/application/use-cases/codeManagement/get-code-management-members-list.use-case';

import type { ChatPerson } from '../chat-app';
import { ChatApps } from '../chat-apps';
import { CHAT_PLATFORMS } from '../chat-channels.types';
import { workspaceOf } from '../chat-connections.service';
import type { AccountSource } from '../persistence/chat-channels.models';
import {
    ChatChannelsRepository,
    type AccountPlace,
    type ChatConnection,
} from '../persistence/chat-channels.repository';
import { GitPeopleService } from './git-people.service';
import { firstNameOf, mayBeSamePerson } from './same-person';

const CACHE_TTL_MS = 5 * 60 * 1000;
/** Members looked for by name at once, and in one visit to the screen. */
const SEARCHES_AT_ONCE = 4;
const MAX_SEARCHES = 40;
const MAX_FOUND = 30;
/** How Azure DevOps names people in a list. Its pull requests use other ids. */
const AZURE_DESCRIPTOR = /^(aad|msa|svc|vssgp)\./;

/** The Kodus workspace whose people these are, and who is asking. */
export interface PeopleOwner {
    organizationId: string;
    teamId: string;
    userId: string;
}

/**
 * How we know: they connected the account, both have the same email, or an
 * owner chose it.
 */
export type KnownBy = 'connected' | 'email' | 'chosen';

export interface PersonAccount {
    source: AccountSource;
    account: { id: string; name: string } | null;
    knownBy?: KnownBy;
    /** Who it may be, by the name. Nothing is sent until someone confirms. */
    suggestion?: { id: string; name: string };
}

export interface PeopleView {
    sources: {
        source: AccountSource;
        /** Its people could not be read now. */
        unavailable: boolean;
    }[];
    people: {
        userId: string;
        name: string;
        email: string;
        accounts: PersonAccount[];
    }[];
}

interface Member {
    userId: string;
    name: string;
    email: string;
}

/** Somebody's account, and how we know it. */
interface Known {
    id: string;
    name: string;
    knownBy: KnownBy;
}

/** Everything about one platform that the screen needs. */
interface Source {
    source: AccountSource;
    place: AccountPlace;
    unavailable: boolean;
    known: Map<string, Known>;
    /** Those who may be this member. */
    candidates(member: Member): Promise<ChatPerson[]>;
}

/** Who each member is in Git, Slack and Discord. */
@Injectable()
export class PeopleService {
    private readonly logger = createLogger(PeopleService.name);

    constructor(
        private readonly repository: ChatChannelsRepository,
        private readonly apps: ChatApps,
        private readonly git: GitPeopleService,
        private readonly cache: CacheService,
        private readonly teamMembers: GetTeamMembersUseCase,
        private readonly gitMembers: GetCodeManagementMemberListUseCase,
        @Inject(USER_SERVICE_TOKEN)
        private readonly users: IUsersService,
    ) {}

    async view(owner: PeopleOwner): Promise<PeopleView> {
        const members = await this.membersOf(owner);
        const sources = await this.sourcesOf(owner, members);
        const suggestions = await Promise.all(
            sources.map((source) => this.suggestionsOf(source, members)),
        );
        return {
            sources: sources.map(({ source, unavailable }) => ({
                source,
                unavailable,
            })),
            people: members.map((member) => ({
                ...member,
                accounts: sources.map(({ source, known }, index) => {
                    const account = known.get(member.userId);
                    if (account) {
                        const { id, name, knownBy } = account;
                        return { source, account: { id, name }, knownBy };
                    }
                    const suggestion = suggestions[index].get(member.userId);
                    return {
                        source,
                        account: null,
                        ...(suggestion ? { suggestion } : {}),
                    };
                }),
            })),
        };
    }

    /** The accounts of a platform to choose from. */
    async search(
        owner: PeopleOwner,
        source: AccountSource,
        text = '',
    ): Promise<{ id: string; name: string }[]> {
        const wanted = text.trim().toLowerCase();
        const found =
            source === 'git'
                ? (await this.gitAccounts(owner)).accounts
                : await this.inChat(
                      await this.connectionOf(source, owner),
                      wanted,
                  );
        return found
            .filter(({ name, handle, email }) =>
                [name, handle, email].some((value) =>
                    value?.toLowerCase().includes(wanted),
                ),
            )
            .slice(0, MAX_FOUND)
            .map(shown);
    }

    /** Says who a member is there. */
    async choose(
        owner: PeopleOwner,
        userId: string,
        source: AccountSource,
        accountId: string,
    ): Promise<void> {
        const member = await this.memberOf(owner, userId);
        const place = await this.placeOf(source, owner);
        const account = await this.accountCalled(owner, source, accountId);
        await this.assertFree(place, member, account);
        await this.repository.choose(place, {
            userId,
            accountId: account.id,
            accountName: account.name,
            chosenBy: owner.userId,
        });
    }

    /** Back to what we find out by ourselves. */
    async forget(
        owner: PeopleOwner,
        userId: string,
        source: AccountSource,
    ): Promise<void> {
        await this.memberOf(owner, userId);
        await this.repository.forgetChosen(
            await this.placeOf(source, owner),
            userId,
        );
    }

    private async membersOf({ teamId }: PeopleOwner): Promise<Member[]> {
        const { members } = await this.teamMembers.execute(teamId);
        return members
            .filter(({ userId, userExists }) => userId && userExists)
            .map(({ userId, name, email }) => ({
                userId,
                name: name || email,
                email,
            }));
    }

    private async memberOf(
        owner: PeopleOwner,
        userId: string,
    ): Promise<Member> {
        const member = (await this.membersOf(owner)).find(
            (one) => one.userId === userId,
        );
        if (!member) {
            throw new NotFoundException(
                'This person is not an active member of the workspace.',
            );
        }
        return member;
    }

    private async sourcesOf(
        owner: PeopleOwner,
        members: Member[],
    ): Promise<Source[]> {
        const connections = await Promise.all(
            CHAT_PLATFORMS.map((platform) =>
                this.repository.findTeamConnection(
                    platform,
                    owner.organizationId,
                    owner.teamId,
                ),
            ),
        );
        return Promise.all([
            this.gitSource(owner, members),
            ...connections
                .filter(Boolean)
                .map((connection) => this.chatSource(connection, members)),
        ]);
    }

    private async gitSource(
        owner: PeopleOwner,
        members: Member[],
    ): Promise<Source> {
        const place = await this.placeOf('git', owner);
        const [{ accounts, unavailable }, seen, chosen] = await Promise.all([
            this.gitAccounts(owner),
            this.git.accounts(owner.organizationId),
            this.repository.findChosen(place),
        ]);
        const names = new Map(accounts.map(({ id, name }) => [id, name]));
        return {
            source: 'git',
            place,
            unavailable,
            known: knownAccounts(
                members,
                [],
                chosen,
                seen.flatMap(({ id, name, emails }) =>
                    emails.map((email) => ({
                        id,
                        name: names.get(id) ?? name,
                        email,
                    })),
                ),
            ),
            candidates: async () => accounts,
        };
    }

    private async chatSource(
        connection: ChatConnection,
        members: Member[],
    ): Promise<Source> {
        const { platform, organizationId } = connection;
        const place = placeIn(connection);
        const [connected, chosen, everyone] = await Promise.all([
            this.repository.findAccounts(platform, organizationId),
            this.repository.findChosen(place),
            this.everyoneIn(connection).catch((error) => {
                this.warn(`Could not list the people in ${platform}`, error);
                return null;
            }),
        ]);
        return {
            source: platform,
            place,
            unavailable: everyone === null,
            known: knownAccounts(
                members,
                connected.map(({ userId, chatUserId, chatUserName }) => ({
                    userId,
                    id: chatUserId,
                    name: chatUserName,
                })),
                chosen,
                everyone ?? [],
            ),
            candidates: async (member) =>
                everyone === null
                    ? []
                    : (everyone ??
                      this.searchIn(connection, firstNameOf(member))),
        };
    }

    /** One each, and only when nobody else could be meant. */
    private async suggestionsOf(
        { source, known, candidates }: Source,
        members: Member[],
    ): Promise<Map<string, { id: string; name: string }>> {
        const taken = new Set([...known.values()].map(({ id }) => id));
        const unknown = members
            .filter(({ userId }) => !known.has(userId))
            .slice(0, MAX_SEARCHES);
        const found: [string, ChatPerson][] = [];
        try {
            for (let at = 0; at < unknown.length; at += SEARCHES_AT_ONCE) {
                await Promise.all(
                    unknown
                        .slice(at, at + SEARCHES_AT_ONCE)
                        .map(async (member) => {
                            const [one, another] = (
                                await candidates(member)
                            ).filter(
                                (person) =>
                                    !taken.has(person.id) &&
                                    mayBeSamePerson(member, person),
                            );
                            if (one && !another) {
                                found.push([member.userId, one]);
                            }
                        }),
                );
            }
        } catch (error) {
            // Only a help: the screen works without them.
            this.warn(`Could not look for members in ${source}`, error);
        }
        const times = (id: string) =>
            found.filter(([, person]) => person.id === id).length;
        return new Map(
            found
                .filter(([, { id }]) => times(id) === 1)
                .map(([userId, person]) => [userId, shown(person)]),
        );
    }

    /** Members of the Git organization, and authors of recent pull requests. */
    private async gitAccounts(
        owner: PeopleOwner,
    ): Promise<{ accounts: ChatPerson[]; unavailable: boolean }> {
        const [listed, seen] = await Promise.all([
            this.gitMembers.execute(owner.teamId).catch((error) => {
                this.warn('Could not list the people in Git', error);
                return { status: 'unavailable' as const, members: [] };
            }),
            this.git.accounts(owner.organizationId),
        ]);
        const accounts = new Map<string, ChatPerson>(
            seen.map(({ id, name }) => [id, { id, name }]),
        );
        for (const { id, name, type } of listed.members) {
            if (type === 'bot') accounts.delete(String(id));
            else if (!AZURE_DESCRIPTOR.test(String(id))) {
                accounts.set(String(id), { id: String(id), name });
            }
        }
        return {
            accounts: [...accounts.values()].sort((a, b) =>
                a.name.localeCompare(b.name),
            ),
            unavailable: listed.status !== 'ok',
        };
    }

    private async inChat(
        connection: ChatConnection,
        name: string,
    ): Promise<ChatPerson[]> {
        return (
            (await this.everyoneIn(connection)) ??
            (await this.searchIn(connection, name))
        );
    }

    /** Undefined: the platform only lets us search. */
    private async everyoneIn(
        connection: ChatConnection,
    ): Promise<ChatPerson[] | undefined> {
        const app = this.apps.get(connection.platform);
        return app.everyone
            ? this.cached(`${placeKey(connection)}:everyone`, () =>
                  app.everyone(workspaceOf(connection)),
              )
            : undefined;
    }

    private async searchIn(
        connection: ChatConnection,
        name: string,
    ): Promise<ChatPerson[]> {
        if (!name) return [];
        const app = this.apps.get(connection.platform);
        return this.cached(
            `${placeKey(connection)}:named:${name}`,
            async () =>
                (await app.search?.(workspaceOf(connection), name)) ?? [],
        );
    }

    private async accountCalled(
        owner: PeopleOwner,
        source: AccountSource,
        accountId: string,
    ): Promise<{ id: string; name: string }> {
        let found: ChatPerson | undefined;
        if (source === 'git') {
            const { accounts } = await this.gitAccounts(owner);
            found = accounts.find(({ id }) => id === accountId);
        } else {
            const connection = await this.connectionOf(source, owner);
            const everyone = await this.everyoneIn(connection);
            found = everyone
                ? everyone.find(({ id }) => id === accountId)
                : await this.apps
                      .get(source)
                      .person?.(workspaceOf(connection), accountId);
        }
        if (!found) {
            throw new NotFoundException('This account is not there anymore.');
        }
        return shown(found);
    }

    private async assertFree(
        place: AccountPlace,
        member: Member,
        account: { id: string; name: string },
    ): Promise<void> {
        const { organizationId, source } = place;
        if (source !== 'git') {
            const connected = await this.repository.findAccounts(
                source,
                organizationId,
            );
            if (connected.some(({ userId }) => userId === member.userId)) {
                throw new ConflictException(
                    `${member.name} connected their own account. Only they can change it.`,
                );
            }
            const theirs = connected.find(
                ({ chatUserId }) => chatUserId === account.id,
            );
            if (theirs) await this.refuseIfActive(theirs.userId, account.name);
        }
        const holder = await this.repository.findChosenByAccount({
            ...place,
            accountId: account.id,
        });
        if (!holder || holder.userId === member.userId) return;
        await this.refuseIfActive(holder.userId, account.name);
        await this.repository.forgetChosen(place, holder.userId);
    }

    /** Whoever left the organization holds no account. */
    private async refuseIfActive(
        userId: string,
        accountName: string,
    ): Promise<void> {
        const [holder] = await this.users.find({ uuid: userId }, [
            STATUS.ACTIVE,
        ]);
        if (holder) {
            throw new ConflictException(
                `${accountName} is already ${holder.email}.`,
            );
        }
    }

    private async placeOf(
        source: AccountSource,
        owner: PeopleOwner,
    ): Promise<AccountPlace> {
        return source === 'git'
            ? { organizationId: owner.organizationId, source }
            : placeIn(await this.connectionOf(source, owner));
    }

    private async connectionOf(
        platform: Exclude<AccountSource, 'git'>,
        { organizationId, teamId }: PeopleOwner,
    ): Promise<ChatConnection> {
        const connection = await this.repository.findTeamConnection(
            platform,
            organizationId,
            teamId,
        );
        if (!connection) {
            throw new NotFoundException(
                `This workspace is not connected to ${this.apps.get(platform).name}.`,
            );
        }
        return connection;
    }

    private async cached<T>(key: string, read: () => Promise<T>): Promise<T> {
        const kept = await this.cache.getFromCache<T>(key);
        if (kept) return kept;
        const value = await read();
        await this.cache.addToCache(key, value, CACHE_TTL_MS);
        return value;
    }

    private warn(message: string, error: unknown): void {
        this.logger.warn({
            message,
            context: PeopleService.name,
            error: error instanceof Error ? error : new Error(String(error)),
        });
    }
}

/** The same order a notice looks for someone in. */
function knownAccounts(
    members: Member[],
    connected: { userId: string; id: string; name: string }[],
    chosen: { userId: string; accountId: string; accountName: string }[],
    withEmail: { id: string; name: string; email?: string }[],
): Map<string, Known> {
    const known = new Map<string, Known>();
    const taken = new Set<string>();
    const add = (userId: string, account: Known) => {
        if (known.has(userId) || taken.has(account.id)) return;
        known.set(userId, account);
        taken.add(account.id);
    };
    for (const { userId, id, name } of connected) {
        add(userId, { id, name, knownBy: 'connected' });
    }
    for (const { userId, accountId, accountName } of chosen) {
        add(userId, { id: accountId, name: accountName, knownBy: 'chosen' });
    }
    const byEmail = new Map(
        withEmail
            .filter(({ email }) => email)
            .map((account) => [account.email.toLowerCase(), account]),
    );
    for (const { userId, email } of members) {
        const account = byEmail.get(email.toLowerCase());
        if (!account) continue;
        add(userId, { id: account.id, name: account.name, knownBy: 'email' });
    }
    return known;
}

/** Two people can have the same name: the handle tells them apart. */
const shown = ({ id, name, handle }: ChatPerson) => ({
    id,
    name: handle && handle !== name ? `${name} (${handle})` : name,
});

const placeIn = ({
    organizationId,
    platform,
    workspaceId,
}: ChatConnection): AccountPlace => ({
    organizationId,
    source: platform,
    workspaceId,
});

const placeKey = ({ platform, workspaceId }: ChatConnection) =>
    `chat-people:${platform}:${workspaceId}`;
