import { ConflictException, NotFoundException } from '@nestjs/common';

import { GitPeopleService } from './git-people.service';
import { PeopleService } from './people.service';

const owner = { organizationId: 'org-1', teamId: 'team-1', userId: 'ana' };
const member = (userId: string, name: string) => ({
    userId,
    name,
    email: `${userId}@acme.test`,
    userExists: true,
});
const ana = member('ana', 'Ana Souza');
const bob = member('bob', 'Bob Oliveira');

function setup({ connected = [] as any[], chosen = [] as any[] } = {}) {
    const same = (place: any) => (one: any) =>
        one.source === place.source &&
        one.workspaceId === (place.workspaceId ?? '');
    const repository = {
        findTeamConnection: async (platform: string) => ({
            platform,
            workspaceId: `${platform}-1`,
            organizationId: 'org-1',
        }),
        findAccounts: async (platform: string) =>
            connected.filter((one) => one.platform === platform),
        findChosen: async (place: any) => chosen.filter(same(place)),
        findChosenByAccount: async (place: any) =>
            chosen
                .filter(same(place))
                .find(({ accountId }) => accountId === place.accountId) ?? null,
        choose: jest.fn(async (place: any, account: any) => {
            chosen.push({ workspaceId: '', ...place, ...account });
        }),
        forgetChosen: jest.fn(async (place: any, userId: string) => {
            const at = chosen.findIndex(
                (one) => same(place)(one) && one.userId === userId,
            );
            if (at >= 0) chosen.splice(at, 1);
        }),
    };
    const everyone = jest.fn(async () => [
        { id: 'U-ana', name: 'Ana', email: 'ANA@acme.test' },
        { id: 'U-bob', name: 'Bob Oliveira', handle: 'bobo' },
    ]);
    const search = jest.fn(async (_: any, name: string) =>
        [
            { id: '1', name: 'Ana Souza', handle: 'anas' },
            { id: '2', name: 'ana.souza' },
            { id: '3', name: 'bob', handle: 'bob_oliveira' },
        ].filter((one) => one.name.toLowerCase().startsWith(name)),
    );
    const person = jest.fn(async (_: any, id: string) =>
        id === '3' ? { id, name: 'bob' } : undefined,
    );
    const apps = {
        get: (platform: string) =>
            platform === 'slack'
                ? { name: 'Slack', everyone }
                : { name: 'Discord', search, person },
    };
    const kept = new Map<string, any>();
    const cache = {
        getFromCache: async (key: string) => kept.get(key) ?? null,
        addToCache: async (key: string, value: any) => kept.set(key, value),
    };
    const active = [
        { uuid: 'ana', email: ana.email },
        { uuid: 'bob', email: bob.email },
    ];
    const users = {
        find: async ({ uuid }: any) =>
            uuid ? active.filter((user) => user.uuid === uuid) : active,
    };
    const findRecentGitAccounts = jest.fn(async () => [
        { id: '10', name: 'ana-dev', emails: ['ana@acme.test'] },
        { id: '11', name: 'boliveira', emails: [] as string[] },
    ]);
    const git = new GitPeopleService(
        repository as any,
        { findRecentGitAccounts } as any,
        users as any,
        cache as any,
    );
    const gitMembers = {
        execute: jest.fn(async () => ({
            status: 'ok',
            members: [
                { id: 10, name: 'ana-dev', type: 'user' },
                { id: 12, name: 'oliveira', type: 'user' },
                { id: 13, name: 'ci', type: 'bot' },
            ],
        })),
    };
    const people = new PeopleService(
        repository as any,
        apps as any,
        git,
        cache as any,
        {
            execute: async () => ({
                members: [ana, bob, { ...ana, userId: 'x', userExists: false }],
            }),
        } as any,
        gitMembers as any,
        users as any,
    );
    const accountsOf = async (userId: string) =>
        Object.fromEntries(
            (await people.view(owner)).people
                .find((one) => one.userId === userId)
                .accounts.map(({ source, ...account }) => [source, account]),
        );
    return {
        people,
        git,
        gitMembers,
        repository,
        everyone,
        search,
        chosen,
        accountsOf,
    };
}

describe('who a member is', () => {
    it('is found by email in Git and Slack', async () => {
        const { accountsOf } = setup();
        expect(await accountsOf('ana')).toMatchObject({
            git: { account: { id: '10', name: 'ana-dev' }, knownBy: 'email' },
            slack: { account: { id: 'U-ana', name: 'Ana' }, knownBy: 'email' },
        });
    });

    it('is only suggested by name, and by nobody when two could be', async () => {
        const { accountsOf } = setup();
        expect(await accountsOf('bob')).toEqual({
            git: { account: null, suggestion: { id: '12', name: 'oliveira' } },
            slack: {
                account: null,
                suggestion: { id: 'U-bob', name: 'Bob Oliveira (bobo)' },
            },
            discord: {
                account: null,
                suggestion: { id: '3', name: 'bob (bob_oliveira)' },
            },
        });
        expect((await accountsOf('ana')).discord).toEqual({ account: null });
    });

    it('is what they connected, before what an owner chose', async () => {
        const { accountsOf } = setup({
            connected: [
                {
                    platform: 'discord',
                    userId: 'bob',
                    chatUserId: '9',
                    chatUserName: 'bobby',
                },
            ],
            chosen: [
                {
                    source: 'discord',
                    workspaceId: 'discord-1',
                    userId: 'bob',
                    accountId: '3',
                    accountName: 'bob',
                },
            ],
        });
        expect((await accountsOf('bob')).discord).toEqual({
            account: { id: '9', name: 'bobby' },
            knownBy: 'connected',
        });
    });

    it('still shows when a platform does not answer', async () => {
        const { people, everyone, gitMembers } = setup();
        everyone.mockRejectedValue(new Error('down'));
        gitMembers.execute.mockRejectedValue(new Error('down'));
        const { sources, people: found } = await people.view(owner);
        expect(sources).toEqual([
            { source: 'git', unavailable: true },
            { source: 'slack', unavailable: true },
            { source: 'discord', unavailable: false },
        ]);
        expect(found[0].accounts[0].account?.id).toBe('10');
    });
});

describe('choosing who a member is', () => {
    it('takes the name from the platform and can be undone', async () => {
        const { people, accountsOf } = setup();
        await people.choose(owner, 'bob', 'discord', '3');
        expect((await accountsOf('bob')).discord).toEqual({
            account: { id: '3', name: 'bob' },
            knownBy: 'chosen',
        });
        await people.forget(owner, 'bob', 'discord');
        expect((await accountsOf('bob')).discord.account).toBeNull();
    });

    it('refuses who is not there, on either side', async () => {
        const { people, repository } = setup();
        await expect(
            people.choose(owner, 'bob', 'discord', '99'),
        ).rejects.toThrow(NotFoundException);
        await expect(
            people.choose(owner, 'stranger', 'discord', '3'),
        ).rejects.toThrow(NotFoundException);
        expect(repository.choose).not.toHaveBeenCalled();
    });

    it('refuses an account of someone else, unless they left', async () => {
        const chosen = [
            {
                source: 'git',
                workspaceId: '',
                userId: 'ana',
                accountId: '11',
                accountName: 'boliveira',
            },
        ];
        const { people, accountsOf } = setup({ chosen });
        await expect(people.choose(owner, 'bob', 'git', '11')).rejects.toThrow(
            ConflictException,
        );
        chosen[0].userId = 'gone';
        await people.choose(owner, 'bob', 'git', '11');
        expect((await accountsOf('bob')).git.account.id).toBe('11');
    });

    it('leaves alone the account someone connected', async () => {
        const { people } = setup({
            connected: [
                {
                    platform: 'discord',
                    userId: 'bob',
                    chatUserId: '9',
                    chatUserName: 'bobby',
                },
            ],
        });
        await expect(
            people.choose(owner, 'bob', 'discord', '3'),
        ).rejects.toThrow('connected their own account');
    });
});

describe('finding accounts to choose from', () => {
    it('filters what is listed and asks Discord by name', async () => {
        const { people, search } = setup();
        expect(await people.search(owner, 'git', 'OLI')).toEqual([
            { id: '11', name: 'boliveira' },
            { id: '12', name: 'oliveira' },
        ]);
        expect(await people.search(owner, 'discord')).toEqual([]);
        expect(search).not.toHaveBeenCalled();
        expect(await people.search(owner, 'discord', 'bob')).toEqual([
            { id: '3', name: 'bob (bob_oliveira)' },
        ]);
    });
});

describe('the member behind a Git account', () => {
    it('is known by a confirmed email, or as chosen', async () => {
        const { people, git } = setup();
        expect(await git.memberWith('org-1', '10')).toBe('ana');
        expect(await git.memberWith('org-1', '11')).toBeNull();
        await people.choose(owner, 'bob', 'git', '11');
        expect(await git.memberWith('org-1', '11')).toBe('bob');
    });
});
