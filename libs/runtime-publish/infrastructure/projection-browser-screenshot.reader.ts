import type { RunProjectionReader, RuntimeRunProjection } from '@libs/runtime/run';

import type { BrowserScreenshotReader } from '../application/evidence-images';
import { type ScreenshotPair, screenshotPairOf } from '../domain/evidence-image-link';

/** The reader the API module binds to RUNTIME_RUN_PROJECTION_STORE (libs/runtime/api/domain/ports.ts RunSummaryReader). */
export type RunVerdictsReader = Pick<RunProjectionReader, 'get'> & {
    getSummary?(runId: string, scope: { organizationId: string }, reportFields: readonly string[]): Promise<RuntimeRunProjection | null>;
};

/**
 * The screenshots of a Run's browser probes, from the verdicts' replay lanes
 * in the Runtime projection, as the Run page reads them (read-only database,
 * filtered by the org of the Run target). Only `findings` and `probes` of the
 * report are moved.
 */
export class ProjectionBrowserScreenshotReader implements BrowserScreenshotReader {
    constructor(private readonly runs: RunVerdictsReader) {}

    async pairsOf(scope: { organizationId: string; runId: string }, probeIds: readonly string[]): Promise<Map<string, ScreenshotPair>> {
        const out = new Map<string, ScreenshotPair>();
        if (!probeIds.length) return out;
        const run = this.runs.getSummary
            ? await this.runs.getSummary(scope.runId, { organizationId: scope.organizationId }, ['findings', 'probes'])
            : await this.runs.get(scope.runId, { organizationId: scope.organizationId });
        if (!run || run.organizationId !== scope.organizationId || run.runId !== scope.runId) return out;
        const wanted = new Set(probeIds);
        for (const v of [...(run.findings ?? []), ...(run.probes ?? [])]) {
            if (!wanted.has(v.probeId) || out.has(v.probeId)) continue;
            const pair = screenshotPairOf(v);
            if (pair) out.set(v.probeId, pair);
        }
        return out;
    }
}
