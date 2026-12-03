import { ERROR_CAUSES } from '@libs/runtime/contracts/enums';

import { publicRunCheck, publicRunEvent, publicRunReason } from './run-public-view';

describe('publicRunCheck', () => {
    // The page and the PR check must agree: a Run with no stored check falls back to the same conclusion the PR got, which depends on why it timed out.
    it('derives a timed out Run\'s check from its timeout cause, as the PR check does', () => {
        expect(publicRunCheck({ state: 'timed_out', timeoutCause: 'capacity' })).toEqual({ conclusion: 'neutral', title: 'No capacity to run in time' });
        expect(publicRunCheck({ state: 'timed_out', timeoutCause: 'approval_expired' })).toEqual({ conclusion: 'neutral', title: 'Approval expired' });
        expect(publicRunCheck({ state: 'timed_out', timeoutCause: 'ran_too_long' })).toEqual({ conclusion: 'timed_out', title: 'Timed out' });
        expect(publicRunCheck({ state: 'timed_out' })).toEqual({ conclusion: 'timed_out', title: 'Timed out' });
    });

    it('keeps the stored check when there is one', () => {
        const check = { conclusion: 'neutral' as const, title: 'kept' };
        expect(publicRunCheck({ state: 'timed_out', timeoutCause: 'ran_too_long', check })).toBe(check);
    });
});

describe('publicRunReason', () => {
    const GENERIC = 'Kody Runtime could not finish this run. Try Run again.';

    it('says a fixed sentence per cause, and tells a Kodus-side planner refusal from the generic one', () => {
        const refused = publicRunReason('errored', 'free text', 'planner_refused');
        expect(refused).toBe("Kody's test planner refused the request. This is a Kodus-side problem; Run again, and if it repeats, contact support.");
        expect(publicRunReason('errored', 'free text', 'llm_unavailable')).not.toBe(refused);
        for (const cause of ERROR_CAUSES) expect(publicRunReason('errored', undefined, cause)).toEqual(expect.any(String));
    });

    it('keeps the generic sentence for a historical row with no cause, or one this build does not know', () => {
        expect(publicRunReason('errored', 'LLM unavailable: boom')).toBe(GENERIC);
        expect(publicRunReason('errored', 'x', 'made_up_cause')).toBe(GENERIC);
        expect(publicRunReason('errored', 'x', 'internal')).toBe(GENERIC);
    });

    it('never lets the free text through, whatever the cause', () => {
        const secret = 'internal host 10.0.0.7 token sk-abc';
        for (const cause of [...ERROR_CAUSES, undefined, 'junk']) expect(publicRunReason('errored', secret, cause)).not.toContain(secret);
    });

    it('leaves the reason of a Run that did not error alone', () => {
        expect(publicRunReason('timed_out', '45 min', 'planner_refused')).toBe('45 min');
    });

    it('puts the same sentence and the cause on the errored state event, and never the free text', () => {
        const event = publicRunEvent({ type: 'state', at: 't', data: { state: 'errored', reason: 'secret 10.0.0.7', errorCause: 'planner_refused', verdictState: 'partly_tested' } });
        expect(event.data).toEqual({
            state: 'errored',
            reason: publicRunReason('errored', undefined, 'planner_refused'),
            errorCause: 'planner_refused',
            verdictState: 'partly_tested',
        });
        expect(JSON.stringify(event)).not.toContain('10.0.0.7');
        expect(publicRunEvent({ type: 'state', at: 't', data: { state: 'errored', reason: 'x', errorCause: 'junk' } }).data).toEqual({ state: 'errored', reason: GENERIC });
    });
});
