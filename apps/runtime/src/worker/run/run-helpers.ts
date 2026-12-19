import type { EntryPoint } from '@libs/runtime/entry-points';
import type { RuntimeRunRequested } from '@libs/runtime/run';

import type { RunDeps } from './ports';
import type { RunEvidence } from './run-evidence';

// Helpers of the Run's body shared by run-orchestrator.ts and replay-probes.ts, moved out of the orchestrator without a change.

export async function phase(deps: RunDeps, req: RuntimeRunRequested, name: string, data: Record<string, unknown> = {}) {
    await deps.step(`phase:${name}`, async () => {
        const at = deps.now().toISOString();
        await deps.projection.upsert(req.runId, { phase: name });
        await deps.events.append(req.organizationId, req.runId, { type: 'phase', at, data: { phase: name, ...data } }, `${req.attempt}:phase:${name}`);
    });
}

/** A Run's evidence target: a write that fails is logged and counted, never silent. */
export function runEvidence(deps: RunDeps, req: RuntimeRunRequested, kind: 'probe' | 'exploration' | 'test'): RunEvidence | undefined {
    if (!deps.evidence) return undefined;
    return {
        organizationId: req.organizationId,
        store: deps.evidence,
        ...(deps.evidenceUploads ? { uploads: deps.evidenceUploads } : {}),
        onError: (e) => {
            const err = e as { code?: unknown; name?: unknown } | undefined;
            const errorCode = typeof err?.code === 'string' ? err.code : typeof err?.name === 'string' ? err.name : 'error';
            deps.log?.warn({ msg: 'evidence.write_failed', runId: req.runId, organizationId: req.organizationId, kind, errorCode });
            deps.metrics.recordEvidenceWriteFailed({ orgId: req.organizationId, kind });
        },
    };
}

/** The changed files that declare an entry point of the diff: what an intended change may be read from (v-core N2). */
export const routeFilesOf = (entryPoints: readonly EntryPoint[], id: string): string[] => [...new Set(entryPoints.filter((e) => e.id === id).map((e) => e.match.file))];
