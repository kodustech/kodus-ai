import { unreachableRound, unreachableSideOf } from './unreachable';

const lost = (side: 'base' | 'pr', over: Record<string, unknown> = {}) => ({ side, afterReset: true, transport: 'lost', vmHealth: 'ok', timedOut: false, fields: {}, ...over }) as any;
const answered = (side: 'base' | 'pr') => ({ side, afterReset: true, transport: 'ok', vmHealth: 'ok', timedOut: false, fields: {}, readyStatus: 200 }) as any;

describe('unreachableSideOf', () => {
    it('stops on a base that did not answer on the last two rounds', () => {
        expect(unreachableSideOf([lost('base'), lost('base')])).toMatchObject({ side: 'base', rounds: 2 });
    });

    it('says both when the PR did not answer on its last round either', () => {
        expect(unreachableSideOf([lost('base'), lost('base'), lost('pr')])).toMatchObject({ side: 'base', both: true });
    });

    it('a PR that never answers is not cut off by one blip of the base: the gate reads it (pr_destabilizes_machine)', () => {
        expect(unreachableSideOf([answered('base'), lost('pr'), lost('pr'), lost('base')])).toBeUndefined();
        expect(unreachableSideOf([lost('pr'), lost('pr'), lost('base')])).toBeUndefined();
    });

    it('a cell that could not be reached is not the app not answering', () => {
        const cell = lost('base', { cellFault: true });
        expect(unreachableRound(cell)).toBe(false);
        expect(unreachableSideOf([cell, cell])).toBeUndefined();
        expect(unreachableRound(lost('base'))).toBe(true);
    });
});
