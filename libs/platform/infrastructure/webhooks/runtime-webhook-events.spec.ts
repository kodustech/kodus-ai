import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';

import { RuntimeWebhookEvents } from './runtime-webhook-events';

const facts = (headSha: unknown) =>
    ({
        organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' },
        repository: { id: '42', name: 'shop' },
        prNumber: 7,
        event: 'opened',
        headSha,
    }) as never;

function setup() {
    const outbox = { create: jest.fn().mockResolvedValue(undefined) };
    const events = new RuntimeWebhookEvents({
        gate: { shouldRecord: jest.fn().mockResolvedValue(true) } as never,
        outbox: outbox as never,
        context: { getContext: jest.fn() } as never,
        platform: PlatformType.GITHUB,
    });
    const warn = jest.fn();
    Object.defineProperty(events, 'logger', {
        value: { log: jest.fn(), warn, error: jest.fn() },
    });
    return { events, outbox, warn };
}

describe('RuntimeWebhookEvents: the head of a pull request', () => {
    it.each([40, 64])('keeps a full id of %i characters', async (length) => {
        const t = setup();
        await t.events.recordPullRequestEvent(facts('a'.repeat(length)));
        expect(JSON.stringify(t.outbox.create.mock.calls)).toContain(
            `"headSha":"${'a'.repeat(length)}"`,
        );
        expect(t.warn).not.toHaveBeenCalled();
    });

    it('drops one of another length and says so, without the value', async () => {
        const t = setup();
        await t.events.recordPullRequestEvent(facts('a'.repeat(52)));
        expect(JSON.stringify(t.outbox.create.mock.calls)).not.toContain(
            'headSha',
        );
        expect(t.warn).toHaveBeenCalledWith(
            expect.objectContaining({
                metadata: expect.objectContaining({
                    repositoryId: '42',
                    prNumber: 7,
                    headLength: 52,
                }),
            }),
        );
    });

    it.each([
        ['names no head', undefined],
        ['abbreviates it, as every Bitbucket Cloud one does', 'a'.repeat(12)],
    ])('says nothing of an event that %s', async (_label, head) => {
        const t = setup();
        await t.events.recordPullRequestEvent(facts(head));
        expect(JSON.stringify(t.outbox.create.mock.calls)).not.toContain(
            'headSha',
        );
        expect(t.outbox.create).toHaveBeenCalled();
        expect(t.warn).not.toHaveBeenCalled();
    });
});
