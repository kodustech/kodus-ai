import { AcceptedRisks, isBroadKey } from './accepted-risks';
import { fakeConnection } from './decision-log.fake';

const repo = { platform: 'github', host: 'github.com', id: '42' };
function store(seed: { risks?: object[] } = {}) {
    const fake = fakeConnection({
        risks: (seed.risks ?? []).map((r) => ({
            organizationId: 'org',
            repository: repo,
            ...r,
        })),
    });
    return { risks: new AcceptedRisks(fake.connection), fake };
}
const day = (n: number) =>
    new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const who = { userId: 'u1', email: 'a@x.io' };
const accept = (until = day(30), reason = 'r') => ({
    key: 'k',
    reason,
    until,
});
it('accepts a check only with a reason and a review date within the year', async () => {
    const { risks, fake } = store();
    await expect(
        risks.decide('org', repo, { key: 'k', until: day(30) }, who),
    ).rejects.toThrow(/why/);
    await expect(
        risks.decide('org', repo, { key: 'k', reason: 'r' }, who),
    ).rejects.toThrow(/review date/);
    await expect(
        risks.decide('org', repo, accept(day(400)), who),
    ).rejects.toThrow(/review date/);
    await expect(
        risks.decide('org', repo, { ...accept(), extra: 1 }, who),
    ).rejects.toThrow(/Choose/);
    expect(fake.insertOne).not.toHaveBeenCalled();

    await risks.decide('org', repo, accept(), who);
    expect(fake.decisions()).toHaveLength(1);
    expect(fake.decisions()[0]).toMatchObject({
        organizationId: 'org',
        repository: repo,
        subject: { kind: 'check', key: 'k' },
        seq: 1,
        action: 'accepted',
        reason: 'r',
        by: who,
    });
});

// FAILS ON OLD CODE: the old store kept one document per check and replaced it.
it('keeps both decisions when a check is accepted again', async () => {
    const { risks, fake } = store();
    const first = day(30);
    await risks.decide('org', repo, accept(first), who);
    await risks.decide('org', repo, accept(day(90), 'later'), who);
    const [one, two] = fake.decisions();
    expect(one).toMatchObject({ seq: 1, action: 'accepted' });
    expect(two).toMatchObject({ seq: 2, action: 'renewed', reason: 'later' });
    expect(two.previousUntil.toISOString().slice(0, 10)).toBe(first);
    expect(fake.writes.updateOne).not.toHaveBeenCalled();
    expect(await risks.list('org', repo)).toEqual([
        expect.objectContaining({ key: 'k', reason: 'later', history: 2 }),
    ]);
});

// FAILS ON OLD CODE: undo deleted the document.
it('revokes by adding an entry, never deleting, and needs a reason', async () => {
    const { risks, fake } = store();
    await risks.decide('org', repo, accept(), who);
    await expect(
        risks.decide('org', repo, { key: 'k', undo: true }, who),
    ).rejects.toThrow('Say why this is no longer accepted.');
    await risks.decide(
        'org',
        repo,
        { key: 'k', undo: true, reason: 'fixed' },
        who,
    );
    expect(fake.decisions().map((d) => d.action)).toEqual([
        'accepted',
        'revoked',
    ]);
    expect(fake.decisions()[1]).toMatchObject({ reason: 'fixed', by: who });
    expect(fake.writes.deleteOne).not.toHaveBeenCalled();
    expect(fake.writes.updateOne).not.toHaveBeenCalled();
    expect(fake.writes.deleteMany).not.toHaveBeenCalled();
    expect(await risks.list('org', repo)).toEqual([]);
    // Undoing what is already revoked records nothing more.
    await risks.decide('org', repo, { key: 'k', undo: true, reason: 'x' }, who);
    expect(fake.decisions()).toHaveLength(2);
    // Accepted again after a revoke is a new acceptance, not a renewal.
    await risks.decide('org', repo, accept(), who);
    expect(fake.decisions()[2]).toMatchObject({ seq: 3, action: 'accepted' });
    expect(fake.decisions()[2].previousUntil).toBeUndefined();
});

it('reads an older mark as the first entry, and a later revoke ends it', async () => {
    const at = new Date(Date.now() - 86_400_000);
    const legacy = {
        organizationId: 'org',
        repository: repo,
        key: 'k',
        reason: 'old reason',
        by: 'old@x.io',
        at,
        until: new Date(Date.now() + 10 * 86_400_000),
    };
    const { risks, fake } = store({ risks: [legacy] });
    expect(await risks.list('org', repo)).toEqual([
        {
            key: 'k',
            reason: 'old reason',
            by: 'old@x.io',
            at: at.toISOString(),
            until: legacy.until.toISOString(),
            expired: false,
            history: 1,
        },
    ]);
    const first = (await risks.history('org', repo, 'k'))[0];
    expect(first).toMatchObject({
        action: 'accepted',
        legacy: true,
        by: { email: 'old@x.io' },
    });
    expect(first.by).not.toHaveProperty('userId');
    // Accepting again while it holds renews it.
    await risks.decide('org', repo, accept(day(60)), who);
    expect(fake.decisions()[0]).toMatchObject({
        action: 'renewed',
        previousUntil: legacy.until,
    });
    await risks.decide(
        'org',
        repo,
        { key: 'k', undo: true, reason: 'gone' },
        who,
    );
    expect(await risks.list('org', repo)).toEqual([]);
    expect(
        (await risks.history('org', repo, 'k')).map((e) => e.action),
    ).toEqual(['revoked', 'renewed', 'accepted']);
    // The older store is never touched.
    expect(fake.writes.updateOne).not.toHaveBeenCalled();
    expect(fake.writes.deleteOne).not.toHaveBeenCalled();
    expect(fake.stores.deep_scan_accepted_risks).toEqual([legacy]);
    await risks.decide('org', repo, accept(), who);
    expect(await risks.list('org', repo)).toHaveLength(1);
});

it('reads a date in the past as expired without a write, and writes it once on a list', async () => {
    const legacy = {
        organizationId: 'org',
        repository: repo,
        key: 'place:secret:x:a.env#K',
        reason: 'r',
        at: new Date(Date.now() - 5 * 86_400_000),
        until: new Date(Date.now() - 86_400_000),
    };
    const { risks, fake } = store({ risks: [legacy] });
    expect([...(await risks.activeKeys('org', repo))]).toEqual([]);
    const listed = await risks.list('org', repo);
    expect(listed[0]).toMatchObject({ expired: true });
    expect(fake.decisions()).toHaveLength(1);
    expect(fake.decisions()[0]).toMatchObject({
        action: 'expired',
        by: 'system',
        seq: 1,
    });
    await risks.list('org', repo);
    expect(fake.decisions()).toHaveLength(1);
    // Due again, accepted again: a new acceptance, not a renewal.
    await risks.decide('org', repo, { ...accept(), key: legacy.key }, who);
    expect(fake.decisions()[1]).toMatchObject({ action: 'accepted' });
});

it('records only the user id when the request has no email', async () => {
    const { risks, fake } = store();
    await risks.decide('org', repo, accept(), { userId: 'u9' });
    expect(fake.decisions()[0].by).toEqual({ userId: 'u9' });
    // A legacy caller passing the email alone still works.
    await risks.decide('org', repo, { ...accept(), key: 'j' }, 'a@x.io');
    expect(fake.decisions()[1].by).toEqual({ email: 'a@x.io' });
});

it('leaves out a check whose review date passed', async () => {
    const { risks } = store({
        risks: [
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
        ],
    });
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
    const { risks } = store({
        risks: [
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
        ],
    });
    expect([...(await risks.activeKeys('org', repo))]).toEqual([
        'place:secret:repository-secret:a.env#K',
    ]);
    expect((await risks.needsReview('org', repo)).map((m) => m.key)).toEqual([
        'secret:repository-secret',
    ]);
});

it('counts toward the limit only what is accepted now, not what was undone or expired', async () => {
    const marks = (n: number, extra: object) =>
        Array.from({ length: n }, (_, i) => ({
            key: 'old' + i,
            reason: 'r',
            by: who,
            at: new Date('2026-01-01'),
            ...extra,
        }));
    const full = store({ risks: marks(500, { until: new Date(day(30)) }) });
    await expect(full.risks.decide('org', repo, accept(), who)).rejects.toThrow(
        /Too many/,
    );

    const past = store({ risks: marks(500, { until: new Date(day(-1)) }) });
    await past.risks.decide('org', repo, accept(), who);
    expect(past.fake.decisions()).toHaveLength(1);
});

it('holds a check accepted again after its date to the limit, and still renews one that is active', async () => {
    const mark = (key: string, days: number) => ({
        key,
        reason: 'r',
        by: who,
        at: new Date('2026-01-01'),
        until: new Date(day(days)),
    });
    const active = Array.from({ length: 500 }, (_, i) => mark('old' + i, 30));
    const { risks, fake } = store({ risks: [...active, mark('past', -1)] });
    await expect(
        risks.decide('org', repo, { ...accept(), key: 'past' }, who),
    ).rejects.toThrow(/Too many/);
    await risks.decide('org', repo, { ...accept(), key: 'old0' }, who);
    expect(fake.decisions().map((d) => d.action)).toEqual(['renewed']);
});
