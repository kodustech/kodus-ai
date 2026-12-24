import type { ChatIdentity } from './chat-channels.types';
import { ChatLinksService, LinkingMember } from './chat-links.service';

/** The repository's rules, over maps. */
function fakeRepository() {
    const connections = new Map<string, any>();
    const members = new Map<string, string>();
    const requests = new Map<string, any>();
    return {
        connections,
        members,
        findConnection: async (at: any) =>
            connections.get(at.workspaceId) ?? null,
        connect: async (c: any) => {
            if (!connections.has(c.workspaceId)) {
                connections.set(c.workspaceId, c);
            }
            return connections.get(c.workspaceId);
        },
        linkMember: async (who: any, organizationId: string, id: string) => {
            members.set(`${who.userId}@${organizationId}`, id);
        },
        createRequest: async (r: any) => {
            requests.set(r.tokenHash, r);
        },
        findRequest: async (hash: string) => requests.get(hash) ?? null,
        approveRequest: async (hash: string, approval: any) => {
            const request = requests.get(hash);
            if (!request || request.codeHash) return false;
            Object.assign(request, approval);
            return true;
        },
        takeApproved: async (who: any, codeHash: string) => {
            for (const [key, r] of requests) {
                if (
                    r.codeHash === codeHash &&
                    r.chatUserId === who.userId &&
                    r.workspaceId === who.workspaceId
                ) {
                    requests.delete(key);
                    return r;
                }
            }
            return null;
        },
    };
}

const ana: ChatIdentity = {
    platform: 'discord',
    workspaceId: 'server-1',
    userId: 'chat-ana',
    userName: 'Ana',
};
const bruno = { ...ana, userId: 'chat-bruno', userName: 'Bruno' };
const owner: LinkingMember = {
    userId: 'user-owner',
    organizationId: 'org-1',
    mayConnect: true,
};
const contributor = { ...owner, userId: 'user-dev', mayConnect: false };
const managed = { name: 'Acme', managedByUser: true };
const notManaged = { name: 'Acme', managedByUser: false };

const setup = () => {
    const repository = fakeRepository();
    const links = new ChatLinksService(
        repository as any,
        { get: () => 'https://kodus.test' } as any,
    );
    const invite = async (who: ChatIdentity, workspace = managed) =>
        new URL(await links.invite(who, workspace)).searchParams.get('token')!;
    return { repository, links, invite };
};

describe('ChatLinksService', () => {
    it('connects the server and links the person who sends the code back', async () => {
        const { repository, links, invite } = setup();
        const token = await invite(ana);

        expect(await links.view(token, owner)).toEqual({
            platform: 'discord',
            chatUserName: 'Ana',
            workspaceName: 'Acme',
            connectsWorkspace: true,
        });
        const code = await links.approve(token, owner, 'team-1');

        // Typed as people type it.
        expect(await links.redeem(ana, ` ${code.toLowerCase()} `)).toBe(
            'linked',
        );
        expect(repository.connections.get('server-1')).toMatchObject({
            organizationId: 'org-1',
            teamId: 'team-1',
            connectedBy: 'user-owner',
        });
        expect(repository.members.get('chat-ana@org-1')).toBe('user-owner');
        // Once.
        expect(await links.redeem(ana, code)).toBe('refused');
    });

    it('does not link whoever sent their own link to someone else', async () => {
        const { repository, links, invite } = setup();
        // Bruno's link, approved by the owner he sent it to: the code is on
        // the owner's screen, and nobody but Bruno can use it.
        const code = await links.approve(await invite(bruno), owner, 'team-1');

        expect(await links.redeem(ana, code)).toBe('refused');
        expect(await links.redeem(bruno, 'KODY-AAAAAAAA')).toBe('refused');
        expect(repository.members.size).toBe(0);
        expect(repository.connections.size).toBe(0);
    });

    it('leaves a message that is not a code for Kody', async () => {
        const { links } = setup();
        expect(await links.redeem(ana, 'review PR 12')).toBeNull();
        expect(await links.redeem(ana, 'what is KODY-AAAAAAAA?')).toBeNull();
    });

    it('approves a link once', async () => {
        const { links, invite } = setup();
        const token = await invite(ana);
        await links.approve(token, owner, 'team-1');
        await expect(links.approve(token, owner, 'team-1')).rejects.toThrow(
            'expired or was already used',
        );
    });

    it('connects a server only for someone who manages both sides', async () => {
        const { links, invite } = setup();
        await expect(
            links.approve(await invite(ana), contributor, 'team-1'),
        ).rejects.toThrow('owner of your Kodus organization');
        await expect(
            links.approve(await invite(ana, notManaged), owner, 'team-1'),
        ).rejects.toThrow('manages the server');
    });

    it('links any member once the server is connected, only to its organization', async () => {
        const { repository, links, invite } = setup();
        await links.redeem(
            ana,
            await links.approve(await invite(ana), owner, 'team-1'),
        );

        const code = await links.approve(
            await invite(bruno, notManaged),
            contributor,
            'team-1',
        );
        expect(await links.redeem(bruno, code)).toBe('linked');
        expect(repository.members.get('chat-bruno@org-1')).toBe('user-dev');

        await expect(
            links.approve(
                await invite(bruno),
                { ...owner, organizationId: 'org-2' },
                'team-9',
            ),
        ).rejects.toThrow('another Kodus organization');
    });

    it('refuses a code when the server went to another organization meanwhile', async () => {
        const { repository, links, invite } = setup();
        const code = await links.approve(await invite(ana), owner, 'team-1');
        repository.connections.set('server-1', { organizationId: 'org-2' });

        expect(await links.redeem(ana, code)).toBe('refused');
        expect(repository.members.size).toBe(0);
    });
});
