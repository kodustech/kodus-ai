import {
    ChatConnectionsService,
    ConnectingMember,
} from './chat-connections.service';

/** The repository's rules, over maps. */
function fakeRepository() {
    const connections = new Map<string, any>();
    const members = new Map<string, any>();
    const authorizations = new Map<string, any>();
    return {
        connections,
        members,
        authorizations,
        findConnection: async (_: string, id: string) =>
            connections.get(id) ?? null,
        findTeamConnection: async (_: string, org: string, team: string) =>
            [...connections.values()].find(
                (c) => c.organizationId === org && c.teamId === team,
            ) ?? null,
        connect: async (c: any) => {
            if (!connections.has(c.workspaceId)) {
                connections.set(c.workspaceId, c);
            }
            return connections.get(c.workspaceId);
        },
        linkMember: async (m: any) => {
            members.set(`${m.chatUserId}@${m.organizationId}`, m.userId);
        },
        findAccount: async (_: string, org: string, user: string) =>
            [...members].some(
                ([key, id]) => key.endsWith(`@${org}`) && id === user,
            )
                ? { chatUserName: 'Ana' }
                : null,
        disconnect: async (_: string, org: string, team: string) => {
            const found = [...connections.values()].find(
                (c) => c.organizationId === org && c.teamId === team,
            );
            connections.delete(found?.workspaceId);
            return found ?? null;
        },
        startAuthorization: async (a: any) => {
            authorizations.set(a.stateHash, a);
        },
        takeAuthorization: async (platform: string, hash: string, by: any) => {
            const a = authorizations.get(hash);
            if (
                !a ||
                a.platform !== platform ||
                a.userId !== by.userId ||
                a.organizationId !== by.organizationId
            ) {
                return null;
            }
            authorizations.delete(hash);
            return a;
        },
    };
}

const owner: ConnectingMember = {
    userId: 'owner',
    email: 'owner@acme.test',
    organizationId: 'org-1',
    mayConnectWorkspace: true,
};
const dev = { ...owner, userId: 'dev', mayConnectWorkspace: false };
const outsider = { ...owner, userId: 'other', organizationId: 'org-2' };

function setup(app: Record<string, unknown> = {}) {
    const repository = fakeRepository();
    const authorize = jest.fn(async (_: any): Promise<any> => ({
        user: { id: 'chat-ana', name: 'Ana' },
        workspace: { id: 'server-1', name: 'Acme' },
    }));
    const service = new ChatConnectionsService(
        repository as any,
        {
            redirectUri: () => 'https://kodus.test/chat/discord',
            get: () => ({
                platform: 'discord',
                name: 'Discord',
                workspaceNoun: 'server',
                available: true,
                setUpUrl: () => 'https://discord.test/new',
                signIn: {
                    pageUrl: async (o: any) =>
                        `https://discord.test/?state=${o.state}&for=${o.connects}`,
                    finish: authorize,
                },
                ...app,
            }),
        } as any,
    );
    const start = async (
        who: ConnectingMember,
        team: string,
        what: 'workspace' | 'account',
        from?: string,
    ) =>
        new URL(await service.start('discord', who, team, what, from))
            .searchParams;
    const finish = (who: ConnectingMember, state: string) =>
        service.finish('discord', who, state, 'code');
    const connectServer = async (who = owner, team = 'team-1') =>
        finish(who, (await start(who, team, 'workspace')).get('state'));
    return { repository, authorize, service, start, finish, connectServer };
}

describe('ChatConnectionsService', () => {
    it('connects the server and the owner in one go', async () => {
        const { repository, connectServer } = setup();

        expect(await connectServer()).toEqual({
            connected: 'workspace',
            accountName: 'Ana',
            workspaceName: 'Acme',
        });
        expect(repository.connections.get('server-1')).toMatchObject({
            organizationId: 'org-1',
            teamId: 'team-1',
            connectedBy: 'owner',
        });
        expect(repository.members.get('chat-ana@org-1')).toBe('owner');
    });

    it('connects only the account of everyone else, without adding the bot', async () => {
        const { repository, finish, start } = setup();
        const url = await start(dev, 'team-1', 'account');

        expect(url.get('for')).toBe('account');
        expect(await finish(dev, url.get('state'))).toEqual({
            connected: 'account',
            accountName: 'Ana',
        });
        expect(repository.members.get('chat-ana@org-1')).toBe('dev');
        expect(repository.connections.size).toBe(0);
    });

    it('is finished only by who started it, and once', async () => {
        const { repository, authorize, finish, start } = setup();
        const state = (await start(dev, 'team-1', 'account')).get('state');

        await expect(finish(owner, state)).rejects.toThrow('expired');
        expect(authorize).not.toHaveBeenCalled();
        expect(repository.members.size).toBe(0);

        await finish(dev, state);
        await expect(finish(dev, state)).rejects.toThrow('expired');
    });

    it('checks the role to connect a server when starting and when finishing', async () => {
        const { repository, finish, start } = setup();

        await expect(start(dev, 'team-1', 'workspace')).rejects.toThrow(
            'Only an owner',
        );
        const state = (await start(owner, 'team-1', 'workspace')).get('state');
        await expect(
            finish({ ...owner, mayConnectWorkspace: false }, state),
        ).rejects.toThrow('Only an owner');
        expect(repository.connections.size).toBe(0);
        expect(repository.members.size).toBe(0);
    });

    it('never takes a server from another organization', async () => {
        const { repository, start, connectServer } = setup();
        await connectServer();

        await expect(connectServer(outsider, 'team-9')).rejects.toThrow(
            'another Kodus organization',
        );
        await expect(
            start(outsider, 'team-9', 'account', 'server-1'),
        ).rejects.toThrow('another Kodus organization');
        expect(repository.connections.get('server-1').organizationId).toBe(
            'org-1',
        );
        expect(repository.members.has('chat-ana@org-2')).toBe(false);
    });

    it('keeps one server per workspace, even with two started at once', async () => {
        const { authorize, repository, finish, start, connectServer } = setup();
        const late = (await start(owner, 'team-1', 'workspace')).get('state');
        await connectServer();

        await expect(start(owner, 'team-1', 'workspace')).rejects.toThrow(
            'already connected to Acme',
        );
        authorize.mockResolvedValue({
            user: { id: 'chat-ana', name: 'Ana' },
            workspace: { id: 'server-2', name: 'Other' },
        });
        await expect(finish(owner, late)).rejects.toThrow(
            'already connected to Acme',
        );
        expect(repository.connections.has('server-2')).toBe(false);
    });

    it('does not connect anything when Discord refuses the code', async () => {
        const { authorize, repository, finish, start } = setup();
        authorize.mockRejectedValue(new Error('invalid_grant'));
        const state = (await start(owner, 'team-1', 'workspace')).get('state');

        await expect(finish(owner, state)).rejects.toThrow('did not confirm');
        expect(repository.members.size).toBe(0);
    });

    describe('Slack', () => {
        const acme = { id: 'T1', name: 'Acme', credential: 'xoxb-1' };

        it('keeps the token of the workspace, never readable', async () => {
            const { authorize, repository, service, connectServer } = setup();
            authorize.mockResolvedValue({
                user: { id: 'U1', name: 'Ana' },
                workspace: { ...acme, kodyId: 'UKODY' },
            });
            await connectServer();

            const stored = repository.connections.get('T1');
            expect(JSON.stringify(stored)).not.toContain('xoxb-1');
            expect(await service.workspace('slack', 'T1')).toEqual({
                ...acme,
                kodyId: 'UKODY',
            });
        });

        it('connects at once when the install serves one workspace', async () => {
            const { repository, service } = setup({
                signIn: undefined,
                only: async () => ({ id: 'T1', name: 'Acme' }),
            });

            await expect(
                service.start('slack', dev, 'team-1', 'workspace'),
            ).rejects.toThrow('Only an owner');
            expect(
                await service.start('slack', owner, 'team-1', 'workspace'),
            ).toBeNull();
            expect(repository.connections.get('T1').teamId).toBe('team-1');
            await expect(
                service.start('slack', outsider, 'team-9', 'workspace'),
            ).rejects.toThrow('another Kodus organization');
            await expect(
                service.start('slack', dev, 'team-1', 'account'),
            ).rejects.toThrow('by their email');
        });

        it('says who the member is there by their email', async () => {
            const personWith = jest.fn(async () => ({ name: 'Ana P' }));
            const { repository, service } = setup({ personWith });
            repository.connections.set('T1', {
                workspaceId: 'T1',
                workspaceName: 'Acme',
                organizationId: 'org-1',
                teamId: 'team-1',
            });

            expect(await service.view('slack', dev, 'team-1')).toMatchObject({
                workspace: { id: 'T1', name: 'Acme' },
                account: { name: 'Ana P', matchedByEmail: true },
            });
            personWith.mockRejectedValue(new Error('Slack is down'));
            expect(await service.view('slack', dev, 'team-1')).toMatchObject({
                account: null,
            });
        });

        it('forgets a workspace that removed Kody, unless it is back', async () => {
            const isIn = jest.fn(async () => true);
            const { repository, service, connectServer } = setup({ isIn });
            await connectServer();

            await service.removedFrom('slack', 'server-1');
            expect(repository.connections.size).toBe(1);
            isIn.mockResolvedValue(false);
            await service.removedFrom('slack', 'server-1');
            expect(repository.connections.size).toBe(0);
        });

        it('disconnects even when it cannot leave', async () => {
            const leave = jest.fn().mockRejectedValue(new Error('down'));
            const { repository, service, connectServer } = setup({ leave });
            await connectServer();

            await service.disconnectWorkspace('slack', owner, 'team-1');
            expect(leave).toHaveBeenCalled();
            expect(repository.connections.size).toBe(0);
        });
    });
});
