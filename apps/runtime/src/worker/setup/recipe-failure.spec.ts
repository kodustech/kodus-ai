import { recipeFailureOf } from './recipe-failure';

// dev 2026-12-16: the app crashed at boot, the repair read only the last 20 lines (the stack's frames, not its `Error:` line),
// and every repair ended `same_failure`.

describe('recipeFailureOf', () => {
    it("keeps the app's first exception line in the evidence the repair reads, beside the last lines", () => {
        const stack = Array.from({ length: 40 }, (_, i) => `    at Module._compile (/app/node_modules/webpack/lib/m${i}.js:1:1)`);
        const message = ['The public service api exited with code 1 before it answered', 'Error: Cannot find module ./config', ...stack].join('\n');
        const out = recipeFailureOf({ kind: 'not_ready', signature: 'setup:not_ready_exited:api:1', message, at: '2026-12-16T00:00:00.000Z' }, undefined);
        expect(out?.failure.evidence).toHaveLength(20);
        expect(out?.failure.evidence[0]).toBe('Error: Cannot find module ./config');
        expect(out?.failure.evidence.at(-1)).toBe(stack.at(-1));
    });
});
