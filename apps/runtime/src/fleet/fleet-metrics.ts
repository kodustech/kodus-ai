import { metrics } from '@opentelemetry/api';

import { CatalogMeter } from '@libs/runtime/telemetry/instruments';

// The fleet's own signals (docs/runtime/alerts.md, "Fleet and provider"): what a host provider refused, how template
// builds end, which pools take no new host and why, and how many saved snapshots the templates hold. Before these the
// fleet had no meter: a provider's 402 showed only in logs and as host_unavailable on Runs.

export const FLEET_METRIC = {
    hostFailed: 'runtime.fleet.host_failed',
    templateBuild: 'runtime.fleet.template_build',
    poolUnscalable: 'runtime.fleet.pool_unscalable',
    savedSnapshots: 'runtime.fleet.saved_snapshots',
} as const;

/**
 * How long a gauge's last reading is reported. Only the replica that holds the reconcile (or rebuild) lock reads them;
 * past this, another replica runs the pass and this one's reading is no longer the fleet's.
 */
export const FLEET_GAUGE_FRESH_MS = 2 * 60_000;

type Meter = Pick<CatalogMeter, 'counter' | 'gauge'>;
type Reading<T> = { at: number; value: T } | null;

export class FleetMetrics {
    private readonly hostFailedCounter;
    private readonly templateBuildCounter;
    private pools: Reading<Map<string, number>> = null;
    private saved: Reading<number> = null;

    constructor(
        meter: Meter = new CatalogMeter(metrics.getMeter('kody-runtime')),
        private readonly now: () => number = Date.now,
        /** At least FLEET_GAUGE_FRESH_MS; the module passes three reconcile intervals when they are longer. */
        private readonly freshMs: number = FLEET_GAUGE_FRESH_MS,
    ) {
        this.hostFailedCounter = meter.counter(FLEET_METRIC.hostFailed);
        this.templateBuildCounter = meter.counter(FLEET_METRIC.templateBuild);
        meter.gauge(FLEET_METRIC.poolUnscalable, () => {
            const r = this.fresh(this.pools);
            return r ? [...r].map(([reason, value]) => ({ value, labels: { reason } })) : [];
        });
        meter.gauge(FLEET_METRIC.savedSnapshots, () => {
            const n = this.fresh(this.saved);
            return n === null ? [] : [{ value: n, labels: {} }];
        });
    }

    private fresh<T>(r: Reading<T>): T | null {
        return r && this.now() - r.at <= this.freshMs ? r.value : null;
    }

    /** A per-run host the fleet gave up on (HOST_FAILURES). */
    hostFailed(reason: string): void {
        this.hostFailedCounter.add(1, { reason });
    }

    /**
     * A template build that ended: `reason` is the failure's (BuildTemplateResult), `none` for one that succeeded. A refusal
     * before any host (the org not admitted, a provider with no saved images) is configuration, not a failed build: not counted.
     */
    templateBuilt(r: { ok: boolean; reason?: string }): void {
        if (!r.ok && (r.reason === 'org_not_admitted' || r.reason === 'no_images')) return;
        this.templateBuildCounter.add(1, { outcome: r.ok ? 'ok' : 'failed', reason: r.ok ? 'none' : (r.reason ?? 'unknown') });
    }

    /** The controlled pools' status at a reconcile pass: the ones that take no new host, counted by reason. */
    poolStatuses(statuses: ReadonlyArray<{ scalable: boolean; reason?: string }>): void {
        const byReason = new Map<string, number>();
        for (const s of statuses) if (!s.scalable) byReason.set(s.reason ?? 'unknown', (byReason.get(s.reason ?? 'unknown') ?? 0) + 1);
        this.pools = { at: this.now(), value: byReason };
    }

    /** The distinct saved snapshots the templates hold (TemplateStore.savedSnapshots), at a rebuild pass. */
    savedSnapshots(n: number): void {
        this.saved = { at: this.now(), value: n };
    }
}
