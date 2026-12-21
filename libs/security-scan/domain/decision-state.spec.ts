import {
    deriveState,
    historyView,
    mergeHistory,
    nextAction,
    riskView,
    type DecisionEntry,
} from './decision-state';

const at = (d: number) => new Date(Date.UTC(2030, 0, 1) + d * 86_400_000);
const entry = (
    e: Partial<DecisionEntry> & { seq: number; at: Date },
): DecisionEntry => ({
    action: 'accepted',
    by: { email: 'a@x.io' },
    ...e,
});

it('lets the last entry decide', () => {
    const now = at(10);
    expect(deriveState([], now).decided).toBe(false);
    const accepted = entry({ seq: 1, at: at(1), until: at(20), reason: 'r' });
    expect(deriveState([accepted], now)).toMatchObject({
        active: true,
        expired: false,
    });
    const revoked = entry({ seq: 2, at: at(2), action: 'revoked' });
    expect(deriveState([accepted, revoked], now)).toMatchObject({
        active: false,
        expired: false,
    });
    expect(riskView('k', [accepted, revoked], now)).toBeUndefined();
});

it('reads a date in the past as expired with no entry written', () => {
    const accepted = entry({ seq: 1, at: at(1), until: at(5), reason: 'r' });
    const state = deriveState([accepted], at(10));
    expect(state).toMatchObject({ active: false, expired: true });
    expect(nextAction(state)).toBe('accepted');
    expect(riskView('k', [accepted], at(10))).toMatchObject({
        expired: true,
        reason: 'r',
        history: 1,
    });
});

it('renews while active, accepts after anything else', () => {
    const accepted = entry({ seq: 1, at: at(1), until: at(20) });
    expect(nextAction(deriveState([accepted], at(2)))).toBe('renewed');
    expect(nextAction(deriveState([], at(2)))).toBe('accepted');
});

it('reads an older mark as the first entry, overridden by newer log entries', () => {
    const merged = mergeHistory(
        { reason: 'old', by: 'o@x.io', at: at(1), until: at(30) },
        [entry({ seq: 1, at: at(3), action: 'revoked' })],
    );
    expect(merged.map((e) => e.action)).toEqual(['accepted', 'revoked']);
    expect(merged[0]).toMatchObject({ legacy: true, by: { email: 'o@x.io' } });
    expect(deriveState(merged, at(4)).active).toBe(false);
    expect(historyView(merged)[1]).toMatchObject({
        action: 'accepted',
        legacy: true,
    });
});
