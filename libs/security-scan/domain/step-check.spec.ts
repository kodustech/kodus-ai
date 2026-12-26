import { execFileSync } from 'node:child_process';
import fixture from './step-check.fixture.json';
import {
    checkSteps,
    noteIdentifiers,
    resolveStepPath,
} from './finding-path';

/** The scanned commit's own text: this repository's code, read with git. */
function showAt(commit: string, file: string): string | undefined {
    try {
        return execFileSync('git', ['show', `${commit}:${file}`], {
            encoding: 'utf8',
            maxBuffer: 16 * 1024 * 1024,
            stdio: ['ignore', 'pipe', 'ignore'],
        });
    } catch {
        return undefined;
    }
}

const commitKnown = (() => {
    try {
        execFileSync('git', ['cat-file', '-e', `${fixture.commit}^{commit}`], {
            stdio: 'ignore',
        });
        return true;
    } catch {
        return false;
    }
})();

describe('noteIdentifiers', () => {
    it('keeps code-like words and routes, not prose', () => {
        const ids = noteIdentifiers(
            'Registers the /npm/ handler; io.ReadAll(body) and maxBytes() read the `fetchDigest` result',
        );
        expect(ids).toEqual(
            expect.arrayContaining([
                '/npm',
                'io.ReadAll',
                'ReadAll',
                'maxBytes',
                'fetchDigest',
            ]),
        );
        expect(ids).not.toContain('Registers');
        expect(ids).not.toContain('handler');
    });
});

describe('checkSteps', () => {
    const file = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'doIt()'];
    const text = file.join('\n');
    const read = (f: string) => (f === 'x.go' ? text : undefined);
    it('labels exact, near and unlocated, never dropping a step', () => {
        const steps = [
            { file: 'x.go', line: 11, note: 'calls doIt()' },
            { file: 'x.go', line: 6, note: 'calls doIt()' },
            { file: 'x.go', line: 1, note: 'calls doIt()' },
            { file: 'gone.go', line: 1, note: 'calls doIt()' },
            { file: 'x.go', line: 11, note: 'plain prose only' },
        ];
        expect(checkSteps(steps, read)).toEqual([
            'exact',
            'near',
            'unlocated',
            'unlocated',
            'unlocated',
        ]);
    });
});

describe('resolveStepPath', () => {
    const listing = new Set([
        'apps/runtime-cell/cmd/egress/main.go',
        'apps/a/x.go',
        'apps/b/x.go',
    ]);
    it('spells a relative tail when one file matches', () => {
        expect(resolveStepPath('cmd/egress/main.go', listing)).toBe(
            'apps/runtime-cell/cmd/egress/main.go',
        );
    });
    it('is unresolved when two files share the tail or none does', () => {
        expect(resolveStepPath('x.go', listing)).toBeUndefined();
        expect(resolveStepPath('nope/y.go', listing)).toBeUndefined();
    });
    it('keeps an exact match and strips an absolute checkout prefix', () => {
        expect(resolveStepPath('./apps/a/x.go', listing)).toBe('apps/a/x.go');
        expect(resolveStepPath('/work/repo/apps/b/x.go', listing)).toBe(
            'apps/b/x.go',
        );
    });
});

(commitKnown ? describe : describe.skip)(
    'the 38 steps of the real round-2 findings',
    () => {
        it('are mostly located, and no finding is dropped', () => {
            const listing = new Set<string>(
                execFileSync(
                    'git',
                    ['ls-tree', '-r', '--name-only', fixture.commit],
                    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
                )
                    .split('\n')
                    .filter(Boolean),
            );
            const counts = { exact: 0, near: 0, unlocated: 0 };
            let total = 0;
            const byLocation = new Map<string, string>();
            for (const f of fixture.findings) {
                const steps = f.steps.map((s) => ({
                    ...s,
                    file: resolveStepPath(s.file, listing) ?? s.file,
                }));
                const labels = checkSteps(steps, (file) =>
                    showAt(fixture.commit, file),
                );
                expect(labels).toHaveLength(f.steps.length);
                labels.forEach((l, i) => {
                    counts[l]++;
                    total++;
                    byLocation.set(`${steps[i].file}:${steps[i].line}`, l);
                });
            }
            expect(total).toBe(38);
            expect(counts.exact).toBeGreaterThanOrEqual(22);
            expect(counts.exact + counts.near).toBeGreaterThanOrEqual(24);
            expect(
                byLocation.get(
                    'apps/runtime-cell/internal/observer/observer.go:429',
                ),
            ).toBe('near');
            // The route text is on line 38 itself: located, never unlocated.
            expect(
                byLocation.get(
                    'apps/runtime-cell/internal/observer/server.go:38',
                ),
            ).not.toBe('unlocated');
        });
    },
);
