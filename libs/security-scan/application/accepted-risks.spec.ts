import { AcceptedRisks, isBroadKey } from './accepted-risks';

const repo = { platform: 'github', host: 'github.com', id: '42' };
function store(existing: object[] = []) {
    const collection = {
        find: jest.fn(() => ({
            sort: () => ({ limit: () => ({ toArray: async () => existing }) }),
        })),
        createIndex: jest.fn(async () => 'ok'),
        countDocuments: jest.fn(async () => 0),
        updateOne: jest.fn(async () => ({})),
        deleteOne: jest.fn(async () => ({})),
    };
    const risks = new AcceptedRisks({ collection: () => collection } as never);
    return { risks, collection };
}
const day = (n: number) =>
    new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

it('accepts a check only with a reason and a review date within the year', async () => {
    const { risks, collection } = store();
    await expect(
        risks.decide('org', repo, { key: 'k', until: day(30) }, 'a@x.io'),
    ).rejects.toThrow(/why/);
    await expect(
        risks.decide('org', repo, { key: 'k', reason: 'r' }, 'a@x.io'),
    ).rejects.toThrow(/review date/);
    await expect(
        risks.decide(
            'org',
            repo,
            { key: 'k', reason: 'r', until: day(400) },
            'a@x.io',
        ),
    ).rejects.toThrow(/review date/);
    await expect(
        risks.decide(
            'org',
            repo,
            { key: 'k', reason: 'r', until: day(30), extra: 1 },
            'a@x.io',
        ),
    ).rejects.toThrow(/Choose/);
    expect(collection.updateOne).not.toHaveBeenCalled();

    await risks.decide(
        'org',
        repo,
        { key: 'k', reason: 'r', until: day(30) },
        'a@x.io',
    );
    const [filter, update] = collection.updateOne.mock.calls[0] as unknown as [
        Record<string, unknown>,
        { $set: Record<string, unknown> },
    ];
    // Scoped to the organization and the exact repository instance.
    expect(filter).toEqual({
        'organizationId': 'org',
        'repository.platform': 'github',
        'repository.host': 'github.com',
        'repository.id': '42',
        'key': 'k',
    });
    expect(update.$set).toMatchObject({ reason: 'r', by: 'a@x.io' });
});

it('leaves out a check whose review date passed', async () => {
    const { risks } = store([
        {
            key: 'image:live',
            reason: 'r',
            at: new Date(),
            until: new Date(Date.now() + 86_400_000),
        },
        {
            key: 'due',
            reason: 'r',
            at: new Date(),
            until: new Date(Date.now() - 86_400_000),
        },
    ]);
    expect([...(await risks.activeKeys('org', repo))]).toEqual(['image:live']);
});

it('tells a broad mark, which names a rule, from a place or an image mark', () => {
    expect(isBroadKey('secret:repository-secret')).toBe(true);
    expect(isBroadKey('agent:mcp-unpinned')).toBe(true);
    expect(isBroadKey('exposure:Bucket is public')).toBe(true);
    expect(
        isBroadKey('place:secret:repository-secret:a.env#AWS access key'),
    ).toBe(false);
    expect(isBroadKey('image:node:20')).toBe(false);
});

it('mutes nothing by a broad mark and lists it as needing review', async () => {
    const future = new Date(Date.now() + 86_400_000);
    const { risks } = store([
        {
            key: 'secret:repository-secret',
            reason: 'r',
            at: new Date(),
            until: future,
        },
        {
            key: 'place:secret:repository-secret:a.env#K',
            reason: 'r',
            at: new Date(),
            until: future,
        },
    ]);
    expect([...(await risks.activeKeys('org', repo))]).toEqual([
        'place:secret:repository-secret:a.env#K',
    ]);
    expect((await risks.needsReview('org', repo)).map((m) => m.key)).toEqual([
        'secret:repository-secret',
    ]);
});
