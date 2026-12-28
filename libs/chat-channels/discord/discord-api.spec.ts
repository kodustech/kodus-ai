import { DiscordApi } from './discord-api';

const api = new DiscordApi('bot');

function discordAnswers(answer: object) {
    return jest
        .spyOn(globalThis, 'fetch')
        .mockImplementation(async () => Response.json(answer));
}

afterEach(() => jest.restoreAllMocks());

it('posts a notice that calls only the people it is for, whatever it says', async () => {
    const sent = discordAnswers({ id: 'm1' });
    const position = await api.post('c1', {
        title: 'Review **failed**',
        body: `@everyone <@9> ${'x'.repeat(5_000)}`,
        mentions: ['1'],
        link: { label: 'Open', url: 'https://kodus.test/pr' },
    });

    expect(position).toEqual({ channelId: 'c1', messageId: 'm1' });
    const body = JSON.parse(String(sent.mock.calls[0][1]?.body));
    expect(body.allowed_mentions).toEqual({ users: ['1'] });
    expect(body.content).toContain('<@1> **Review \\*\\*failed\\*\\***');
    expect(body.content).toContain('[Open](https://kodus.test/pr)');
    expect(body.content.length).toBeLessThanOrEqual(2_000);
});

it('offers only the channels people write in', async () => {
    discordAnswers([
        { id: '1', name: 'general', type: 0 },
        { id: '2', name: 'Voice', type: 2 },
        { id: '3', name: 'news', type: 5 },
        { id: '4', name: 'Projects', type: 4 },
    ]);
    expect(await api.channels('s1')).toEqual([
        { id: '1', name: 'general' },
        { id: '3', name: 'news' },
    ]);
});

it('knows the message another one quotes', async () => {
    discordAnswers({ message_reference: { message_id: 'm0' } });
    const at = { channelId: 'c1', messageId: 'm1' };
    expect(await api.quotedBy(at)).toEqual({
        channelId: 'c1',
        messageId: 'm0',
    });
    discordAnswers({});
    expect(await api.quotedBy(at)).toBeUndefined();
});

it('finds people by name, without the bots', async () => {
    const sent = discordAnswers([
        {
            nick: null,
            user: { id: '1', username: 'ana_s', global_name: 'Ana' },
        },
        { user: { id: '2', username: 'anabot', bot: true } },
    ]);
    expect(await api.search('s1', 'an&limit=1')).toEqual([
        { id: '1', name: 'Ana', handle: 'ana_s' },
    ]);
    expect(String(sent.mock.calls[0][0])).toContain('query=an%26limit%3D1&');
});

it('says nobody has an id Discord does not know, or that is none', async () => {
    const sent = jest
        .spyOn(globalThis, 'fetch')
        .mockImplementation(async () => new Response('{}', { status: 404 }));
    expect(await api.person('s1', '5')).toBeUndefined();
    expect(await api.person('s1', '../../users/@me')).toBeUndefined();
    expect(sent).toHaveBeenCalledTimes(1);
});
