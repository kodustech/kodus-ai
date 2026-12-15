import type { RuntimeSuiteRequested } from '@libs/runtime/contracts/runtime-commands';
import { type RuntimeSuitePublishRequested, suitePublishKey } from '@libs/runtime/run';
import { buildSuiteReport, type SuiteReport, suiteConclusionOf } from '@libs/runtime/suite';
import { errorSignature } from '@libs/runtime/suite/error-signature';

import type { PgSuiteRuns } from './pg-suite-runs';
import type { SuiteServiceResult } from './suite-service';

/** What the publisher hands the broker: the Runtime's side of the publish queue (`AmqpSuitePublishRequester`). */
export interface SuitePublishRequester {
    request(msg: RuntimeSuitePublishRequested): Promise<void>;
}

const ZERO = { passed: 0, failed: 0, skipped: 0, notRun: 0 };

/** The check says when the suite ran from the recipe the environment booted rather than one committed in the repository. */
const sourceOf = (cmd: RuntimeSuiteRequested): { source?: 'environment' } => (cmd.suiteSource === 'environment' ? { source: 'environment' } : {});
const NO_CLASSES = { regression: 0, preExisting: 0, flaky: 0, unclassified: 0, infra: 0 };

/**
 * The suite's check (docs/runtime/e2e-suites.md section 10.1) as the Runtime asks it: opened `in_progress` when the suite
 * starts, closed with the conclusion of the run's stored state. The report is read from what the run stored (the first-pass
 * results, the classification, how the specs were chosen, the baseline and the drift), so a replay publishes the same thing. A
 * baseline has no PR and publishes nothing; neither does an environment with no suite. Run mode and CI mode publish the same
 * check; they differ in the target the product stored (`targetId`: the Run, or the suite run) and in the link the product adds.
 */
export class SuitePublisher {
    constructor(
        private readonly runs: Pick<PgSuiteRuns, 'get' | 'results'>,
        private readonly requester: SuitePublishRequester,
    ) {}

    async started(cmd: RuntimeSuiteRequested): Promise<void> {
        if (cmd.mode === 'baseline' || cmd.mode === 'shadow') return;
        await this.requester.request({
            ...this.envelope(cmd, 'running'),
            check: { status: 'in_progress' },
            report: {
                state: 'running',
                mode: cmd.mode,
                mainSha: cmd.mainSha,
                ...(cmd.prSha ? { prSha: cmd.prSha } : {}),
                selection: { mode: 'full', total: 0 },
                totals: ZERO,
                classes: NO_CLASSES,
                annotations: [],
                annotationsOmitted: 0,
                requestedAt: cmd.requestedAt,
                ...sourceOf(cmd),
            },
        });
    }

    /** Fail the CI check before diagnosis, using the same idempotency key as the final fallback. */
    async testsFailed(
        cmd: RuntimeSuiteRequested,
        planned: readonly string[],
        quarantined: ReadonlyMap<
            string,
            ReadonlyArray<{ title: string; signature: string }>
        >,
        cwd?: string,
    ): Promise<boolean> {
        if (cmd.mode !== 'ci' || !planned.length) return false;
        const run = await this.runs.get(cmd.organizationId, cmd.suiteRunId);
        if (!run || run.mode !== 'ci' || run.state !== 'running') return false;
        const results = (await this.runs.results(cmd.organizationId, cmd.suiteRunId)).filter(r => r.phase === 'shard');
        const pending = new Set(planned);
        if (pending.size !== planned.length || results.length !== planned.length) return false;
        let failed = false;
        for (const r of results) {
            if (!pending.delete(r.spec) || !['passed', 'failed', 'skipped'].includes(r.status) || !r.tests.length) return false;
            const hasFailure = r.tests.some(t => typeof t === 'object' && t !== null && 'status' in t && t.status === 'failed');
            if (hasFailure !== (r.status === 'failed')) return false;
            failed ||=
                hasFailure &&
                r.tests.some((t) => {
                    if (
                        typeof t !== 'object' ||
                        t === null ||
                        !('status' in t) ||
                        t.status !== 'failed' ||
                        !('title' in t)
                    )
                        return false;
                    const attempts =
                        'attempts' in t && Array.isArray(t.attempts)
                            ? t.attempts
                            : [];
                    const error = [...attempts]
                        .reverse()
                        .find((a) => a?.status === 'failed')?.error;
                    const signature = errorSignature(
                        typeof error === 'string' ? error : undefined,
                    );
                    return (
                        !signature ||
                        !quarantined
                            .get(r.spec)
                            ?.some(
                                (k) =>
                                    k.title === t.title &&
                                    k.signature === signature,
                            )
                    );
                });
        }
        if (!failed) return false;
        const report = buildSuiteReport({
            run: { mode: 'ci', state: 'failed', mainSha: run.mainSha, ...(run.prSha ? { prSha: run.prSha } : {}), requestedAt: run.requestedAt.toISOString() },
            results,
            gate: 'strict',
            ...(cwd ? { cwd } : {}),
            selection: run.selection ?? { mode: 'full', total: planned.length },
        });
        await this.requester.request({ ...this.envelope(cmd, 'final'), check: { status: 'completed', conclusion: 'failure' }, report: { ...report, ...sourceOf(cmd) } });
        return true;
    }

    async finished(cmd: RuntimeSuiteRequested, result: SuiteServiceResult, suite: { cwd?: string; gate?: 'default' | 'strict' }): Promise<void> {
        if (cmd.mode === 'baseline' || cmd.mode === 'shadow' || result.status === 'off') return;
        const built = await this.reportOf(cmd, result, suite);
        if (!built) return;
        const report = { ...built, ...sourceOf(cmd) };
        await this.requester.request({ ...this.envelope(cmd, 'final'), check: { status: 'completed', conclusion: suiteConclusionOf(report.state, report.neutralReason) }, report });
    }

    /** The check of a suite that was cancelled before it had a stored run to report from (a cancel between the opening of the check and the engine): closed cancelled, with no results. */
    async cancelled(cmd: RuntimeSuiteRequested): Promise<void> {
        if (cmd.mode === 'baseline' || cmd.mode === 'shadow') return;
        await this.requester.request({
            ...this.envelope(cmd, 'final'),
            check: { status: 'completed', conclusion: suiteConclusionOf('cancelled') },
            report: {
                state: 'cancelled',
                mode: cmd.mode,
                mainSha: cmd.mainSha,
                ...(cmd.prSha ? { prSha: cmd.prSha } : {}),
                selection: { mode: 'full', total: 0 },
                totals: ZERO,
                classes: NO_CLASSES,
                annotations: [],
                annotationsOmitted: 0,
                requestedAt: cmd.requestedAt,
                ...sourceOf(cmd),
            },
        });
    }

    private envelope(cmd: RuntimeSuiteRequested, phase: 'running' | 'final') {
        return { suiteRunId: cmd.suiteRunId, targetId: cmd.targetId ?? cmd.suiteRunId, attempt: cmd.mode === 'run' ? cmd.parentRunAttempt ?? 1 : 1, key: suitePublishKey(cmd.suiteRunId, phase), correlationId: `suite-${cmd.suiteRunId}` };
    }

    private async reportOf(cmd: RuntimeSuiteRequested, result: Exclude<SuiteServiceResult, { status: 'off' }>, suite: { cwd?: string; gate?: 'default' | 'strict' }): Promise<SuiteReport | undefined> {
        const run = await this.runs.get(cmd.organizationId, cmd.suiteRunId);
        if (!run || run.mode === 'baseline' || run.mode === 'shadow') return undefined;
        const results = await this.runs.results(cmd.organizationId, cmd.suiteRunId);
        const total = new Set(results.filter((r) => r.phase === 'shard').map((r) => r.spec)).size;
        return buildSuiteReport({
            run: {
                state: run.state,
                mode: run.mode,
                mainSha: run.mainSha,
                ...(run.prSha ? { prSha: run.prSha } : {}),
                ...(run.mergeBase ? { mergeBase: run.mergeBase } : {}),
                requestedAt: run.requestedAt.toISOString(),
                ...(run.finishedAt ? { finishedAt: run.finishedAt.toISOString() } : {}),
            },
            ...(suite.cwd ? { cwd: suite.cwd } : {}),
            ...(suite.gate ? { gate: suite.gate } : {}),
            results,
            ...(run.quarantineDecisions ? { quarantineDecisions: run.quarantineDecisions } : {}),
            ...(run.classification ? { classification: run.classification } : {}),
            // A run that never said how it chose ran the whole suite; no reason is invented for it.
            selection: run.selection ?? { mode: 'full', total },
            ...(run.baselineSha ? { baseline: { sha: run.baselineSha } } : {}),
            ...(run.baseDrift ? { baseDrift: run.baseDrift } : {}),
            ...(result.status === 'unavailable' ? { unavailable: result.reason } : {}),
        });
    }
}
