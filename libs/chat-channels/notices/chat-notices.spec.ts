import { ConflictException, NotFoundException } from '@nestjs/common';

import {
    CHAT_EVENTS,
    EVENT_DEFAULTS,
} from '@libs/notifications/domain/catalog/defaults';
import { NotificationEvent } from '@libs/notifications/domain/catalog/events';

import { ChatNoticeSettingsService } from './chat-notice-settings.service';
import { ChatNoticesService } from './chat-notices.service';

const kody = { id: 'C1', name: 'kody' };
const dev = { id: 'C2', name: 'dev' };
const owner = { organizationId: 'org-1', teamId: 'team-1' };
const ana = { userId: 'ana', email: 'ana@acme.test' };
const bob = { userId: 'bob', email: 'bob@acme.test' };

const connectionOf = (platform: string, more = {}) => ({
    platform,
    workspaceId: `${platform}-1`,
    organizationId: 'org-1',
    teamId: 'team-1',
    noticeChannel: kody as typeof kody | undefined,
    noticeRoutes: [] as any[],
    ...more,
});

function setup(connections = [connectionOf('slack')]) {
    const notify = jest.fn(async (_: any, to: any, _notice: any) => ({
        channelId: to.channelId ?? 'DM',
        messageId: 'm1',
    }));
    const saveNotice = jest.fn();
    const repository = {
        findNoticeConnections: async () =>
            connections.filter(({ noticeChannel }) => noticeChannel),
        findConnection: async (platform: string) =>
            connections.find((c) => c.platform === platform) ?? null,
        findTeamConnection: async (platform: string) =>
            connections.find((c) => c.platform === platform) ?? null,
        // Ana connected her account; Bob is only known by email.
        findAccount: async (_p: string, _o: string, userId: string) =>
            userId === 'ana' ? { chatUserId: 'U-ana' } : null,
        findChosenByMember: async ({ userId, source, workspaceId }: any) =>
            userId === 'cleo' &&
            source === 'discord' &&
            workspaceId === 'discord-1'
                ? { accountId: 'D-cleo' }
                : null,
        setNoticeChannel: async (connection: any, channel: any) => {
            connection.noticeChannel = channel;
        },
        setNoticeRoutes: async (connection: any, routes: any) => {
            connection.noticeRoutes = routes;
        },
        saveNotice,
    };
    const apps = {
        webUrl: (path: string) => `https://kodus.test${path}`,
        get: (platform: string) => ({
            name: platform,
            channels: async () => [kody, dev],
            personWith:
                platform === 'slack'
                    ? async (email: string) =>
                          email === bob.email ? { id: 'U-bob' } : undefined
                    : undefined,
            notify,
        }),
    };
    const notices = new ChatNoticesService(repository as any, apps as any);
    return {
        connections,
        notify,
        saveNotice,
        notices,
        settings: new ChatNoticeSettingsService(
            repository as any,
            apps as any,
            notices,
        ),
    };
}

const cleo = { userId: 'cleo', email: 'cleo@acme.test' };

const query = (event: NotificationEvent, people = [ana, bob]) => ({
    event,
    organizationId: 'org-1',
    mentions: async () => people,
    direct: async () => people,
});

describe('where a notice goes', () => {
    it('is the channel chosen, calling who it is about by account or email', async () => {
        const { notices } = setup();
        expect(
            await notices.targetsOf(query(NotificationEvent.REVIEW_FAILED)),
        ).toEqual([
            {
                platform: 'slack',
                organizationId: 'org-1',
                workspaceId: 'slack-1',
                to: { channelId: 'C1' },
                mentions: ['U-ana', 'U-bob'],
            },
        ]);
    });

    it('is nowhere for what is off unless asked for, or without a channel', async () => {
        const { notices } = setup();
        expect(
            await notices.targetsOf(
                query(NotificationEvent.REVIEW_AUTO_APPROVED),
            ),
        ).toEqual([]);
        const none = setup([
            connectionOf('slack', { noticeChannel: undefined }),
        ]);
        expect(
            await none.notices.targetsOf(
                query(NotificationEvent.REVIEW_FAILED),
            ),
        ).toEqual([]);
    });

    it('is each person, once, for what concerns only them', async () => {
        const routes = {
            noticeRoutes: [
                { event: NotificationEvent.REVIEW_FAILED, to: 'direct' },
            ],
        };
        const { notices } = setup([
            connectionOf('slack', routes),
            connectionOf('discord', routes),
        ]);
        expect(
            (
                await notices.targetsOf(query(NotificationEvent.REVIEW_FAILED))
            ).map(({ platform, to }) => [platform, to]),
        ).toEqual([
            ['slack', { chatUserId: 'U-ana' }],
            ['slack', { chatUserId: 'U-bob' }],
        ]);
    });
});

it('reaches who an owner said a member is', async () => {
    const { notices } = setup([
        connectionOf('discord', {
            noticeRoutes: [
                { event: NotificationEvent.REVIEW_FAILED, to: 'direct' },
            ],
        }),
    ]);
    const targets = await notices.targetsOf(
        query(NotificationEvent.REVIEW_FAILED, [cleo, bob]),
    );
    expect(targets.map(({ to }) => to)).toEqual([{ chatUserId: 'D-cleo' }]);
});

it('says who every notice is for', () => {
    for (const event of CHAT_EVENTS) {
        const { defaultRoles, involved } = EVENT_DEFAULTS[event];
        expect([event, Boolean(defaultRoles || involved)]).toEqual([
            event,
            true,
        ]);
    }
});

describe('posting a notice', () => {
    const target = {
        platform: 'slack' as any,
        organizationId: 'org-1',
        workspaceId: 'slack-1',
        to: { channelId: 'C1' },
        mentions: [],
    };
    const text = {
        event: NotificationEvent.REVIEW_FAILED,
        title: 'Review failed',
        body: 'boom',
        url: '/pull-requests',
    };

    it('links to the web app and remembers where it was said', async () => {
        const { notices, notify, saveNotice } = setup();
        await notices.post(target, text);
        expect(notify.mock.calls[0][2].link.url).toBe(
            'https://kodus.test/pull-requests',
        );
        expect(saveNotice).toHaveBeenCalledWith(
            expect.objectContaining({
                channelId: 'C1',
                messageId: 'm1',
                title: 'Review failed',
            }),
        );
    });

    it('is not repeated because it could not be remembered', async () => {
        const { notices, saveNotice } = setup();
        saveNotice.mockRejectedValue(new Error('mongo down'));
        await expect(notices.post(target, text)).resolves.toBeUndefined();
    });

    it('never reaches a chat that now belongs to another organization', async () => {
        const { notices, notify } = setup([
            connectionOf('slack', { organizationId: 'org-2' }),
        ]);
        await notices.post(target, text);
        expect(notify).not.toHaveBeenCalled();
    });
});

describe('choosing what a chat hears about', () => {
    const none = () =>
        setup([connectionOf('slack', { noticeChannel: undefined })]);

    it('takes a channel by its name and says hello there', async () => {
        const { settings, connections, notify, saveNotice } = none();
        expect(await settings.setChannel('slack', owner, '#Dev')).toEqual(dev);
        // People answer it too.
        expect(saveNotice).toHaveBeenCalledTimes(1);
        expect(connections[0].noticeChannel).toEqual(dev);
        expect(notify.mock.calls[0][1]).toEqual({ channelId: 'C2' });
    });

    it('keeps no channel Kody cannot write in, or is not in', async () => {
        const { settings, connections, notify } = none();
        notify.mockRejectedValue(new Error('Missing Access'));
        await expect(
            settings.setChannel('slack', owner, 'dev'),
        ).rejects.toBeInstanceOf(ConflictException);
        await expect(
            settings.setChannel('slack', owner, 'secret'),
        ).rejects.toBeInstanceOf(NotFoundException);
        expect(connections[0].noticeChannel).toBeUndefined();
    });

    it('sends some events elsewhere, and the rest where they went', async () => {
        const { settings, notices } = setup();
        const { events } = await settings.setEvents('slack', owner, {
            events: [NotificationEvent.IDE_RULES_SYNC_FAILED],
            to: 'channel',
            channel: 'dev',
        });
        const routeOf = (event: NotificationEvent) =>
            events.find((e) => e.event === event);
        expect(routeOf(NotificationEvent.IDE_RULES_SYNC_FAILED)).toMatchObject({
            to: 'channel',
            channel: dev,
        });
        expect(
            routeOf(NotificationEvent.REVIEW_FAILED)?.channel,
        ).toBeUndefined();

        const [target] = await notices.targetsOf(
            query(NotificationEvent.IDE_RULES_SYNC_FAILED),
        );
        expect(target.to).toEqual({ channelId: 'C2' });
    });

    it('asks for the channel before any event', async () => {
        await expect(
            none().settings.setEvents('slack', owner, {
                events: [NotificationEvent.REVIEW_FAILED],
                to: 'off',
            }),
        ).rejects.toBeInstanceOf(ConflictException);
    });
});
