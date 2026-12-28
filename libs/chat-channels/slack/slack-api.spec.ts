import { createAppUrl, SlackApi } from './slack-api';

const api = new SlackApi('https://slack.test/api/');

function slackAnswers(answer: object) {
    return jest
        .spyOn(globalThis, 'fetch')
        .mockImplementation(async () => Response.json({ ok: true, ...answer }));
}

afterEach(() => jest.restoreAllMocks());

describe('who someone is in Slack', () => {
    const ana = {
        id: 'U1',
        team_id: 'T1',
        profile: { email: 'ana@acme.test', display_name: 'Ana' },
    };
    const emailOf = async (user: object) => {
        slackAnswers({ user });
        return (await api.person('xoxb', 'T1', { user: 'U1' }))?.email;
    };

    it('is told by the email of the workspace connected', async () => {
        expect(await emailOf(ana)).toBe('ana@acme.test');
        expect(
            await emailOf({
                ...ana,
                team_id: 'E1',
                enterprise_user: { teams: ['T0', 'T1'] },
            }),
        ).toBe('ana@acme.test');
    });

    // Another company sets the emails of its own people.
    it.each([
        ['is from another workspace', { team_id: 'T2' }],
        ['is a stranger in a shared channel', { is_stranger: true }],
        ['never confirmed the email', { is_email_confirmed: false }],
        ['left', { deleted: true }],
        ['is a bot', { is_bot: true }],
    ])('is not told when the person %s', async (_, but) => {
        expect(await emailOf({ ...ana, ...but })).toBeUndefined();
    });
});

it('posts a notice whose text can neither call people nor draw links', async () => {
    const sent = slackAnswers({ channel: 'C1', ts: '1.2' });
    const position = await api.post('xoxb', 'C1', {
        title: 'Review *failed*',
        body: 'See <!channel> & <https://evil.test|here>',
        mentions: ['U1'],
        link: { label: 'Open', url: 'https://kodus.test/pr' },
        hint: 'Reply here',
    });

    expect(position).toEqual({ channelId: 'C1', messageId: '1.2' });
    const body = new URLSearchParams(String(sent.mock.calls[0][1]?.body));
    const [section] = JSON.parse(body.get('blocks') ?? '[]');
    expect(section.text.text).toBe(
        [
            '<@U1> *Review ∗failed∗*',
            'See &lt;!channel&gt; &amp; &lt;https://evil.test|here&gt;',
            '<https://kodus.test/pr|Open>',
        ].join('\n'),
    );
});

it('says why Slack refused, without the credential', async () => {
    slackAnswers({ ok: false, error: 'invalid_auth' });
    const refused = api.workspaceOf('xoxb-secret');
    await expect(refused).rejects.toThrow('invalid_auth');
    await expect(refused).rejects.not.toThrow('xoxb-secret');
});

it('fills in the application, with the redirect only when Slack takes it', () => {
    const manifestFor = (redirect: string) =>
        JSON.parse(
            new URL(createAppUrl(redirect)).searchParams.get('manifest_json'),
        );

    const manifest = manifestFor('http://10.0.0.5:3000/chat/slack');
    expect(manifest.settings.socket_mode_enabled).toBe(true);
    expect(manifest.oauth_config.scopes.bot).toContain('users:read.email');
    expect(manifest.oauth_config.redirect_urls).toBeUndefined();
    expect(
        manifestFor('https://kodus.test/chat/slack').oauth_config.redirect_urls,
    ).toEqual(['https://kodus.test/chat/slack']);
});

it('lists the people of the workspace, page by page', async () => {
    const pages = [
        {
            members: [
                { id: 'USLACKBOT', team_id: 'T1', name: 'slackbot' },
                { id: 'U1', team_id: 'T1', name: 'ana', profile: {} },
            ],
            response_metadata: { next_cursor: 'next' },
        },
        { members: [{ id: 'U2', team_id: 'T2', name: 'guest' }] },
    ];
    jest.spyOn(globalThis, 'fetch').mockImplementation(async () =>
        Response.json({ ok: true, ...pages.shift() }),
    );
    expect(await api.everyone('xoxb', 'T1')).toEqual([
        { id: 'U1', name: 'ana', handle: 'ana' },
    ]);
    expect(pages).toEqual([]);
});
