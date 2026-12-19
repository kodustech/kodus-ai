import { ThreatModels } from './threat-models';

const repo = { platform: 'github', host: 'github.com', id: '42' };
function store() {
    const collection = {
        find: jest.fn(() => ({ limit: () => ({ toArray: async () => [] }) })),
        createIndex: jest.fn(async () => 'ok'),
        countDocuments: jest.fn(async () => 0),
        updateOne: jest.fn(async () => ({})),
        updateMany: jest.fn(async () => ({})),
        deleteOne: jest.fn(async () => ({})),
        bulkWrite: jest.fn(async () => ({})),
    };
    return {
        models: new ThreatModels({ collection: () => collection } as never),
        collection,
    };
}
const seen = {
    path: 'src/a.ts',
    entryPoints: 1,
    authChecks: 0,
    sinks: 0,
    classes: [],
    frameworks: [],
};

it("records what a scan saw without touching the team's marks, and flags only after a complete map", async () => {
    const { models, collection } = store();
    await models.recordSeen('org', repo, [seen], false);
    const [[[op]]] = collection.bulkWrite.mock.calls as any;
    expect(Object.keys(op.updateOne.update.$set)).toEqual([
        'organizationId',
        'repository',
        'path',
        'seen',
    ]);
    expect(op.updateOne.filter).toMatchObject({
        'organizationId': 'org',
        'repository.id': '42',
        'path': 'src/a.ts',
    });
    expect(collection.updateMany).not.toHaveBeenCalled();
    await models.recordSeen('org', repo, [seen], true);
    expect(collection.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ path: { $nin: ['src/a.ts'] } }),
        { $set: { notSeen: true } },
    );
    expect(collection.deleteOne).not.toHaveBeenCalled();
});

it('takes marks from the lists only, keeps the note for people, and clears without deleting a mapped area', async () => {
    const { models, collection } = store();
    await expect(
        models.mark('org', repo, { path: '../x', criticality: 'high' }, 'a'),
    ).rejects.toThrow(/Choose/);
    await expect(
        models.mark('org', repo, { path: 'src/', note: 'only' }, 'a'),
    ).rejects.toThrow(/at least one/);
    await models.mark(
        'org',
        repo,
        { path: 'src/', criticality: 'high', note: 'billing lives here' },
        'a@x.io',
    );
    const [filter, update] = collection.updateOne.mock.calls[0] as any;
    expect(filter.path).toBe('src/');
    expect(update.$set.team).toMatchObject({
        criticality: 'high',
        note: 'billing lives here',
        by: 'a@x.io',
    });
    await models.mark('org', repo, { path: 'src/', clear: true }, 'a');
    expect(collection.deleteOne).toHaveBeenCalledWith(
        expect.objectContaining({ path: 'src/', seen: { $exists: false } }),
    );
    expect(collection.updateOne).toHaveBeenLastCalledWith(
        expect.objectContaining({ path: 'src/' }),
        { $unset: { team: '' } },
    );
});
