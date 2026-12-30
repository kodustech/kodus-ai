import { DecisionLog } from './decision-log';
import { fakeConnection } from './decision-log.fake';

const input = {
    organizationId: 'org',
    subject: { kind: 'issue' as const, key: 'i1' },
    action: 'accepted' as const,
    by: { userId: 'u1' },
};

it('only adds and reads: nothing on it updates or removes an entry', () => {
    const names = [
        ...Object.getOwnPropertyNames(DecisionLog.prototype),
        ...Object.getOwnPropertyNames(new DecisionLog({} as never)),
    ].filter((n) => n !== 'constructor');
    expect(
        names.filter((n) => /update|delete|remove|save|replace|set/i.test(n)),
    ).toEqual([]);
    expect(Object.getOwnPropertyNames(DecisionLog.prototype)).toEqual(
        expect.arrayContaining(['insert', 'find']),
    );
});

it('numbers the entries of a subject 1, 2, 3', async () => {
    const fake = fakeConnection();
    const log = new DecisionLog(fake.connection);
    expect(await log.insert(input)).toEqual({ seq: 1 });
    expect(await log.insert({ ...input, action: 'revoked' })).toEqual({
        seq: 2,
    });
    expect(
        await log.insert({ ...input, subject: { kind: 'issue', key: 'i2' } }),
    ).toEqual({ seq: 1 });
    const found = await log.find({
        organizationId: 'org',
        subjectKey: 'issue:i1',
    });
    expect(found.map((f) => f.entry.seq)).toEqual([1, 2]);
});

it('retries with the next number when another writer took its number', async () => {
    const fake = fakeConnection();
    const log = new DecisionLog(fake.connection);
    await log.insert(input);
    // A second writer read the log before the first insert landed.
    const racing = new DecisionLog(fake.connection);
    const latest = jest.spyOn(racing as any, 'latest');
    latest.mockResolvedValueOnce(0);
    latest.mockResolvedValue(1);
    expect(await racing.insert({ ...input, action: 'revoked' })).toEqual({
        seq: 2,
    });
    expect(fake.decisions().map((d) => d.seq)).toEqual([1, 2]);
});

it('writes an entry that follows a given number once, and gives the second writer nothing', async () => {
    const fake = fakeConnection();
    const log = new DecisionLog(fake.connection);
    await log.insert(input);
    expect(
        await log.insert(
            { ...input, action: 'expired', by: 'system' },
            { after: 1 },
        ),
    ).toEqual({ seq: 2 });
    expect(
        await log.insert(
            { ...input, action: 'expired', by: 'system' },
            { after: 1 },
        ),
    ).toBeUndefined();
    expect(fake.decisions()).toHaveLength(2);
});
