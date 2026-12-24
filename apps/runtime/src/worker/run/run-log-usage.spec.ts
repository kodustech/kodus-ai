import { addTokens, finishedLine, newTally } from './run-log';
it('keeps measured counters and explicitly marks partial/unknown provider usage instead of counting a reservation as actual usage', () => {
    const tally = newTally();
    addTokens(tally, {
        inputTokens: 7,
        outputTokens: 3,
        measurement: 'partial',
    } as any);
    addTokens(tally, {
        inputTokens: 0,
        outputTokens: 0,
        measurement: 'unknown',
    } as any);
    expect(
        finishedLine(
            { runId: 'r', attempt: 1, organizationId: 'o', correlationId: 'c' },
            { state: 'partly_tested' },
            tally,
        ),
    ).toMatchObject({
        inputTokens: 7,
        outputTokens: 3,
        tokenMeasurement: 'partial',
    });
});
it('does not add a partial marker to legacy complete measured usage', () => {
    const tally = newTally();
    addTokens(tally, { inputTokens: 7, outputTokens: 3 });
    expect(
        finishedLine(
            { runId: 'r', attempt: 1, organizationId: 'o', correlationId: 'c' },
            { state: 'partly_tested' },
            tally,
        ),
    ).not.toHaveProperty('tokenMeasurement');
});

it('run.finished carries the planner\'s declined cause counts, and nothing when none was given', async () => {
    const { declinedCountsOf } = await import('./run-log');
    expect(declinedCountsOf([{ declinedCause: 'needs_login' }, { declinedCause: 'needs_login' }, { declinedCause: 'other' }, {}])).toEqual({ needs_login: 2, other: 1 });
    expect(declinedCountsOf([{}])).toBeUndefined();
    expect(declinedCountsOf([{ declinedCause: 'needs_login' }, { declinedCause: 'token sk-live-123 in the reason' }])).toEqual({ needs_login: 1 });
    const ids = { runId: 'r', attempt: 1, organizationId: 'o', correlationId: 'c' };
    const withCounts = finishedLine(ids, { state: 'partly_tested' }, { ...newTally(), declined: { needs_login: 3 } });
    expect(withCounts.declined).toEqual({ needs_login: 3 });
    expect(finishedLine(ids, { state: 'partly_tested' }, newTally())).not.toHaveProperty('declined');
});
