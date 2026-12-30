import {
    GOLDEN_UNITS,
    loadGoldenSurface,
} from './surface/testing/golden-surface';
import { rankCandidates } from './scan-units';

/**
 * Rank stability on a real repository: the 9 areas its real scan read (6 real
 * findings, 5 of them found through the entry-point rule) must keep the first
 * ranks, whatever sinks are added to the pattern map.
 */
describe('rankCandidates on the golden surface', () => {
    const { surface, sourceFiles } = loadGoldenSurface();
    const ranked = rankCandidates(surface, Infinity, sourceFiles);

    it('keeps the 9 real units as ranks 0-8, in order', () => {
        expect(ranked.slice(0, 9).map((c) => c.file)).toEqual([
            ...GOLDEN_UNITS,
        ]);
    });

    it('lifts observer.go above rank 115, the rank it had without resource_exhaustion sinks', () => {
        const rank = ranked.findIndex((c) =>
            c.file.endsWith('internal/observer/observer.go'),
        );
        expect(rank).toBeGreaterThanOrEqual(0);
        expect(rank).toBeLessThan(115);
    });

    it('still plans the real units for resource_exhaustion with no same-class sink hit', () => {
        // A same-class-sink gate would drop this lens from every real unit:
        // none of them has a resource_exhaustion sink hit, and 5 of the 6
        // real findings were found by exactly this lens.
        for (const file of GOLDEN_UNITS) {
            expect(surface.files[file].classes).not.toContain(
                'resource_exhaustion',
            );
            const planned = ranked.find((r) => r.file === file)!;
            expect(planned.entryPoints).toBeGreaterThan(0);
            expect(planned.classes).toContain('resource_exhaustion');
        }
    });

    it('plans a route file whose map holds no resource_exhaustion sink at all', () => {
        const only = rankCandidates(
            {
                languages: ['typescript'],
                hits: [],
                files: {
                    'src/routes.ts': {
                        entryPoints: 2,
                        authChecks: 0,
                        sinks: 0,
                        classes: [],
                    },
                },
                errors: [],
            },
            Infinity,
            [],
        );
        expect(only[0].classes).toContain('resource_exhaustion');
    });
});
