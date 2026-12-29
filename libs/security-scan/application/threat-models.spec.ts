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
        deleteMany: jest.fn(async () => ({})),
        bulkWrite: jest.fn(async () => ({})),
    };
    return {
        models: new ThreatModels({ collection: () => collection } as never),
        collection,
    };
}
const deduced = {
    path: 'src/pay/',
    exposure: 'public' as const,
    assets: ['payment' as const],
    reason: 'charges cards',
};

it("records what a scan deduced without touching the team's version, and drops older ones only after a whole read", async () => {
    const { models, collection } = store();
    await models.recordDeduced('org', repo, [deduced], false);
    const [[[op]]] = collection.bulkWrite.mock.calls as any;
    expect(Object.keys(op.updateOne.update)).toEqual(['$set']);
    expect(Object.keys(op.updateOne.update.$set)).toEqual([
        'organizationId',
        'repository',
        'path',
        'kodus',
    ]);
    expect(op.updateOne.filter).toMatchObject({
        'organizationId': 'org',
        'repository.id': '42',
        'path': 'src/pay/',
    });
    expect(collection.updateMany).not.toHaveBeenCalled();
    expect(collection.deleteMany).not.toHaveBeenCalled();

    await models.recordDeduced('org', repo, [deduced], true);
    const gone = {
        kodus: { $exists: true },
        path: { $nin: ['src/pay/'] },
    };
    expect(collection.deleteMany).toHaveBeenCalledWith(
        expect.objectContaining({ ...gone, team: { $exists: false } }),
    );
    expect(collection.updateMany).toHaveBeenCalledWith(
        expect.objectContaining(gone),
        { $unset: { kodus: '' } },
    );
});

it('keeps the last answer when a scan deduced nothing', async () => {
    const { models, collection } = store();
    await models.recordDeduced('org', repo, [], true);
    expect(collection.bulkWrite).not.toHaveBeenCalled();
    expect(collection.deleteMany).not.toHaveBeenCalled();
    expect(collection.updateMany).not.toHaveBeenCalled();
});

it('removes a wrong area by remembering it, and nothing else with it', async () => {
    const { models, collection } = store();
    await models.mark(
        'org',
        repo,
        { path: 'src/pay/', removed: true, note: 'x', criticality: 'high' },
        'a',
    );
    const [, update] = collection.updateOne.mock.calls[0] as any;
    expect(update.$set.team).toEqual({
        removed: true,
        by: 'a',
        at: expect.any(Date),
    });
    expect(collection.deleteOne).not.toHaveBeenCalled();
});

it('takes marks from the lists only, keeps the note for people, and goes back to what Kodus deduced', async () => {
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
        expect.objectContaining({ path: 'src/', kodus: { $exists: false } }),
    );
    expect(collection.updateOne).toHaveBeenLastCalledWith(
        expect.objectContaining({ path: 'src/' }),
        { $unset: { team: '' } },
    );
});

it('holds the first team mark on an area Kodus deduced to the limit', async () => {
    const { models, collection } = store();
    // The area exists with no team mark, and the team's marks are at the limit.
    collection.countDocuments.mockImplementation((async (filter: any) =>
        filter.path ? (filter.team ? 0 : 1) : 100_000) as never);
    await expect(
        models.mark(
            'org',
            repo,
            { path: 'src/pay/', criticality: 'high' },
            'a',
        ),
    ).rejects.toThrow('Too many areas');
    expect(collection.updateOne).not.toHaveBeenCalled();
});

it('logs an index that was not built, by its code alone', async () => {
    const { models, collection } = store();
    const warn = jest
        .spyOn((models as any).logger, 'warn')
        .mockImplementation(() => undefined);
    collection.createIndex.mockRejectedValue(
        Object.assign(new Error('dup key: { path: "src/pay/" }'), {
            code: 11000,
        }) as never,
    );
    await models.recordDeduced('org', repo, [deduced], false);
    expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: { code: 11000 } }),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('src/pay/');
});
