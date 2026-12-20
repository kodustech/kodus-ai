import { declinedCauseCounts, REJECTED_REASON_LOG_CHARS, REJECTED_REASONS_LOG_MAX, rejectedReasonsForLog } from '../application/use-cases/test-planner.use-case';

describe('the planner round log line', () => {
    it('counts the declined causes', () => {
        expect(declinedCauseCounts([{ cause: 'needs_login' }, { cause: 'needs_login' }, { cause: 'other' }])).toEqual({ needs_login: 2, other: 1 });
        expect(declinedCauseCounts([])).toEqual({});
    });

    it('keeps at most 10 rejected reasons, each cut to 160 characters', () => {
        const reasons = Array.from({ length: 14 }, (_, i) => `probe p${i}: ${'x'.repeat(400)}`);
        const out = rejectedReasonsForLog(reasons);
        expect(out).toHaveLength(REJECTED_REASONS_LOG_MAX);
        for (const r of out) expect(r.length).toBeLessThanOrEqual(REJECTED_REASON_LOG_CHARS);
        expect(rejectedReasonsForLog(['probe p1: duplicate id'])).toEqual(['probe p1: duplicate id']);
    });
});
