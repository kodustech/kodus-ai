import { SetupJournal, STEP_DETAIL_MAX } from './setup-journal';

function journal() {
    const saved: unknown[] = [];
    const rec = { state: 'setting_up', steps: [], blockers: [] } as never;
    const j = new SetupJournal(rec, async (_id, fn) => fn(), { now: () => new Date('2026-12-11T10:00:00.000Z'), store: { save: async (r: unknown) => void saved.push(r) } as never });
    return { j, rec: rec as { steps: Array<{ detail?: string }> } };
}

describe('a failed step\'s detail', () => {
    // Review of #2981: the first 2000 characters of a long build log are the command and its progress; the cause is
    // near the end, and the environment page picks its key line from this detail.
    it('keeps the cause of a build log longer than the bound, not only its start', async () => {
        const { j, rec } = journal();
        const s = await j.start('boot');
        const log = [
            '#5 [app 3/7] RUN npm ci',
            ...Array.from({ length: 200 }, (_, i) => `#5 ${i}.0 npm http fetch GET 200 http://mirror.cell.internal:8080/npm/pkg-${i}`),
            '#5 9.9 npm error 404 Not Found - GET http://mirror.cell.internal:8080/npm/left-padx',
            'ERROR: failed to solve: process "/bin/sh -c npm ci" did not complete successfully: exit code: 1',
        ].join('\n');
        expect(log.length).toBeGreaterThan(STEP_DETAIL_MAX);

        await j.finish(s, 'failed', log);

        const detail = rec.steps[0].detail ?? '';
        expect(Array.from(detail).length).toBeLessThanOrEqual(STEP_DETAIL_MAX);
        expect(detail.startsWith('#5 [app 3/7] RUN npm ci')).toBe(true);
        expect(detail).toContain('#5 9.9 npm error 404 Not Found - GET http://mirror.cell.internal:8080/npm/left-padx');
        expect(detail.endsWith('did not complete successfully: exit code: 1')).toBe(true);
    });

    it('keeps a short detail as it is', async () => {
        const { j, rec } = journal();
        const s = await j.start('boot');
        await j.finish(s, 'failed', 'cell c-1 refused the claim');
        expect(rec.steps[0].detail).toBe('cell c-1 refused the claim');
    });
});
