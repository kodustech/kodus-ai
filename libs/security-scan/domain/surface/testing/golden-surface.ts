import { readFileSync } from 'fs';
import { join } from 'path';

import type { SurfaceHit, SurfaceMap, VulnClass } from '../surface.types';

/**
 * The surface of the Kodus repository at commit e980fa5d, mapped with the
 * production patterns (resource_exhaustion sinks included) and the real
 * ripgrep: a repository whose real deep scan found 6 bugs, 5 of them
 * resource_exhaustion, all through the entry-point rule. A file is
 * [entryPoints, authChecks, sinks, classes, modelCallSinks]. Files the
 * patterns saw nothing in are not listed: `tailFiles` of them follow the
 * mapped ones in the plan.
 */
interface GoldenFile {
    commit: string;
    /** Files only the resource_exhaustion sinks put on the map. */
    newlyMappedBySinks: string[];
    tailFiles: number;
    files: Record<string, [number, number, number, string, number]>;
}

export const GOLDEN_UNITS = [
    'apps/runtime-cell/internal/policy/control/control.go',
    'apps/runtime-cell/cmd/injector/main.go',
    'apps/api/src/controllers/auth.controller.ts',
    'apps/runtime-cell/cmd/cell/main.go',
    'apps/runtime-cell/cmd/egress/main.go',
    'apps/runtime-cell/internal/observer/server.go',
    'apps/runtime-cell/internal/mirror/cache.go',
    'apps/runtime-cell/internal/mirror/goproxy.go',
    'apps/runtime-cell/internal/mirror/oci.go',
] as const;

export function loadGoldenSurface(): {
    surface: SurfaceMap;
    /** Every source file, the mapped ones and the tail. */
    sourceFiles: string[];
    tailFiles: number;
    /** Files that held no hit before the resource_exhaustion sinks existed. */
    newlyMappedBySinks: ReadonlySet<string>;
} {
    const golden = JSON.parse(
        readFileSync(join(__dirname, 'golden-surface.json'), 'utf8'),
    ) as GoldenFile;
    const files: SurfaceMap['files'] = {};
    const hits: SurfaceHit[] = [];
    for (const [
        file,
        [entryPoints, authChecks, sinks, classes, llm],
    ] of Object.entries(golden.files)) {
        files[file] = {
            entryPoints,
            authChecks,
            sinks,
            classes: (classes ? classes.split(',') : []) as VulnClass[],
        };
        for (let i = 0; i < llm; i++) {
            hits.push({
                file,
                line: i + 1,
                text: 'model call',
                patternId: 'golden.llm',
                role: 'sink',
                language: 'typescript',
                vulnClass: 'llm',
            });
        }
    }
    const tail = Array.from(
        { length: golden.tailFiles },
        (_, i) => `tail/file-${i}.ts`,
    );
    return {
        surface: { languages: [], hits, files, errors: [] },
        sourceFiles: [...Object.keys(files), ...tail],
        tailFiles: golden.tailFiles,
        newlyMappedBySinks: new Set(golden.newlyMappedBySinks),
    };
}
