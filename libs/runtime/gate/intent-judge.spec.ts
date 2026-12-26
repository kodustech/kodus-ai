import { goesToJudge, INTENT_JUDGMENTS, outcomeWithJudge } from './intent-judge';

const changed = { verdict: 'finding', findingKind: 'behavior_change', prServerError: false } as const;
const mismatch = { verdict: 'intent_mismatch', prServerError: false } as const;

describe('the gate and the judge together', () => {
    it.each([changed, mismatch])('both see a problem: the check fails (%o)', (d) => {
        expect(outcomeWithJudge(d, 'unintended')).toBe('fails');
    });

    // Behavior: text in the PR that sways the judge can at most turn a failure into a question.
    it.each(['intended', 'uncertain'] as const)('the judge says %s where the gate flags: a question, never cleared', (judgment) => {
        expect(outcomeWithJudge(changed, judgment)).toBe('asks');
        expect(outcomeWithJudge(mismatch, judgment)).toBe('asks');
    });

    it.each(['not_reproduced', 'new_endpoint', 'described_change', 'pre_existing', 'inconclusive'] as const)('the judge never fails what the gate did not flag: %s', (verdict) => {
        expect(goesToJudge({ verdict, prServerError: false })).toBe(false);
        for (const j of INTENT_JUDGMENTS) expect(outcomeWithJudge({ verdict, prServerError: false }, j)).toBe('as_is');
    });

    // Behavior: the gate files a PR's 5xx and a failed given request as behavior changes; neither may become a question.
    it.each([
        ['a 5xx of the PR', { ...changed, prServerError: true }],
        ['a given request that fails on the PR', { ...changed, differingFields: ['given'] }],
        ['an error on a new endpoint', { ...changed, findingKind: 'new_endpoint_error' as const }],
        ['a machine the PR brings down', { ...changed, findingKind: 'pr_destabilizes_machine' as const }],
        ['a change the diff spells out', { ...changed, intendedChange: [] }],
    ])('never judged: %s', (_, d) => {
        for (const j of INTENT_JUDGMENTS) expect(outcomeWithJudge(d, j)).toBe('as_is');
    });

    it('no answer from the judge leaves the verdict of the gate', () => {
        expect(outcomeWithJudge(changed, undefined)).toBe('as_is');
    });
});
