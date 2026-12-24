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
        startAuthorization: async (a: any) => {
            authorizations.set(a.stateHash, a);
        },
        takeAuthorization: async (hash: string, by: any) => {
            const a = authorizations.get(hash);
            if (
                !a ||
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
    organizationId: 'org-1',
    mayConnectWorkspace: true,
};
const dev = { ...owner, userId: 'dev', mayConnectWorkspace: false };
const outsider = { ...owner, userId: 'other', organizationId: 'org-2' };

function setup() {
    const repository = fakeRepository();
    const authorize = jest.fn(async (_: any): Promise<any> => ({
        user: { id: 'chat-ana', name: 'Ana' },
        server: { id: 'server-1', name: 'Acme' },
    }));
    const service = new ChatConnectionsService(
        repository as any,
        {
            available: true,
            clientSecret: 'secret',
            redirectUri: 'https://kodus.test/chat/discord',
            api: {
                authorizationUrl: async (o: any) =>
                    `https://discord.test/?state=${o.state}&bot=${o.addsBot}`,
                authorize,
            },
        } as any,
    );
    const start = async (...args: Parameters<typeof service.start>) =>
        new URL(await service.start(...args)).searchParams;
    const connectServer = async (who = owner, team = 'team-1') =>
        service.finish(
            who,
            (await start(who, team, 'workspace')).get('state'),
            'code',
        );
    return { repository, authorize, service, start, connectServer };
}

describe('ChatConnectionsService', () => {
    it('connects the server and the owner in one go', async () => {
        const { repository, connectServer } = setup();

        expect(await connectServer()).toEqual({
            connected: 'workspace',
            accountName: 'Ana',
            serverName: 'Acme',
        });
        expect(repository.connections.get('server-1')).toMatchObject({
            organizationId: 'org-1',
            teamId: 'team-1',
            connectedBy: 'owner',
        });
        expect(repository.members.get('chat-ana@org-1')).toBe('owner');
    });

    it('connects only the account of everyone else, without adding the bot', async () => {
        const { repository, service, start } = setup();
        const url = await start(dev, 'team-1', 'account');

        expect(url.get('bot')).toBe('false');
        expect(await service.finish(dev, url.get('state'), 'code')).toEqual({
            connected: 'account',
            accountName: 'Ana',
        });
        expect(repository.members.get('chat-ana@org-1')).toBe('dev');
        expect(repository.connections.size).toBe(0);
    });

    it('is finished only by who started it, and once', async () => {
        const { repository, authorize, service, start } = setup();
        const state = (await start(dev, 'team-1', 'account')).get('state');

        await expect(service.finish(owner, state, 'code')).rejects.toThrow(
            'expired',
        );
        expect(authorize).not.toHaveBeenCalled();
        expect(repository.members.size).toBe(0);

        await service.finish(dev, state, 'code');
        await expect(service.finish(dev, state, 'code')).rejects.toThrow(
            'expired',
        );
    });

    it('checks the role to connect a server when starting and when finishing', async () => {
        const { repository, service, start } = setup();

        await expect(start(dev, 'team-1', 'workspace')).rejects.toThrow(
            'Only an owner',
        );
        const state = (await start(owner, 'team-1', 'workspace')).get('state');
        await expect(
            service.finish(
                { ...owner, mayConnectWorkspace: false },
                state,
                'code',
            ),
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
        const { authorize, repository, service, start, connectServer } =
            setup();
        const late = (await start(owner, 'team-1', 'workspace')).get('state');
        await connectServer();

        await expect(start(owner, 'team-1', 'workspace')).rejects.toThrow(
            'already connected to Acme',
        );
        authorize.mockResolvedValue({
            user: { id: 'chat-ana', name: 'Ana' },
            server: { id: 'server-2', name: 'Other' },
        });
        await expect(service.finish(owner, late, 'code')).rejects.toThrow(
            'already connected to Acme',
        );
        expect(repository.connections.has('server-2')).toBe(false);
    });

    it('does not connect anything when Discord refuses the code', async () => {
        const { authorize, repository, service, start } = setup();
        authorize.mockRejectedValue(new Error('invalid_grant'));
        const state = (await start(owner, 'team-1', 'workspace')).get('state');

        await expect(service.finish(owner, state, 'code')).rejects.toThrow(
            'did not confirm',
        );
        expect(repository.members.size).toBe(0);
    });
});
