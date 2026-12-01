import { publicRunCheck } from './run-public-view';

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
