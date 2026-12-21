import type { StepView } from '../../domain/contracts/policy.contract';
import { ForceFinalizePolicy } from './force-finalize.policy';

const view = (stepNumber: number, maxSteps: number): StepView => ({
    runId: 'r',
    agentId: 'finder',
    stepNumber,
    maxSteps,
    steps: [],
    messages: [],
    activeTools: ['grep', 'readFile', 'submitResult'],
});

describe('ForceFinalizePolicy', () => {
    const p = new ForceFinalizePolicy({ doneToolName: 'submitResult' });

    it('does nothing before the last 2 steps', () => {
        expect(p.prepareStep(view(0, 20))).toEqual({});
        expect(p.prepareStep(view(17, 20))).toEqual({});
    });

    it('restricts to ONLY the done tool in the last 2 steps', () => {
        const d = p.prepareStep(view(18, 20));
        expect(d.activeTools).toEqual(['submitResult']);
        expect(d.injectNote?.content).toContain('submitResult');
        expect(d.emit?.[0].kind).toBe('force-finalize');
    });

    it('honors a custom withinLastSteps', () => {
        const p3 = new ForceFinalizePolicy({
            doneToolName: 'submitResult',
            withinLastSteps: 3,
        });
        expect(p3.prepareStep(view(16, 20))).toEqual({});
        expect(p3.prepareStep(view(17, 20)).activeTools).toEqual([
            'submitResult',
        ]);
    });

    describe('keepTools (append-only history)', () => {
        const k = new ForceFinalizePolicy({
            doneToolName: 'submitResult',
            keepTools: true,
        });

        it('never narrows the tools and counts down a 3-step run from step 1', () => {
            const notes = [0, 1, 2].map((n) => k.prepareStep(view(n, 3)));
            for (const d of notes) expect(d.activeTools).toBeUndefined();
            const only =
                ' Only findings sent through submitResult count; a text reply ends the run with none.';
            expect(notes.map((d) => d.injectNote?.content)).toEqual([
                'You are on step 1 of 3. Call submitResult with your findings by step 3.' +
                    only,
                'You are on step 2 of 3. Call submitResult with your findings on this step or the next.' +
                    only,
                'You are on step 3 of 3. Call submitResult now with the findings you have.' +
                    only,
            ]);
        });

        it('stays quiet before the last 2 steps of a long run', () => {
            expect(k.prepareStep(view(17, 20))).toEqual({});
            const d = k.prepareStep(view(19, 20));
            expect(d.activeTools).toBeUndefined();
            expect(d.injectNote?.content).toBe(
                'You are on step 20 of 20. Call submitResult now with the findings you have. Only findings sent through submitResult count; a text reply ends the run with none.',
            );
        });
    });
});
