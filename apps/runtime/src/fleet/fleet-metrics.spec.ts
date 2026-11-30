import { FLEET_GAUGE_FRESH_MS, FLEET_METRIC, FleetMetrics } from './fleet-metrics';

// The fleet's signals as a scrape reads them: counters by reason, and gauges only while the reading is the fleet's own
// (the replica that ran the pass); a replica that stopped running it reports nothing rather than an old count.

function world() {
    let now = 1_000_000;
    const added: Array<[string, Record<string, unknown>]> = [];
    const gauges = new Map<string, () => Array<{ value: number; labels: Record<string, unknown> }>>();
    const meter = {
        counter: (name: string) => ({ add: (_v: number, labels: Record<string, unknown> = {}) => void added.push([name, labels]) }),
        gauge: (name: string, read: () => Array<{ value: number; labels: Record<string, unknown> }>) => void gauges.set(name, read),
    };
    const m = new FleetMetrics(meter as never, () => now);
    return { m, added, read: (name: string) => gauges.get(name)!(), advance: (ms: number) => void (now += ms) };
}

describe('the fleet metrics', () => {
    it('counts a host the fleet gave up on by its reason, and a template build by outcome and reason', () => {
        const w = world();
        w.m.hostFailed('provider_refused');
        w.m.templateBuilt({ ok: false, reason: 'provider_blocked' });
        w.m.templateBuilt({ ok: true });
        // A refusal before any host is configuration, not a failed build.
        w.m.templateBuilt({ ok: false, reason: 'org_not_admitted' });
        w.m.templateBuilt({ ok: false, reason: 'no_images' });
        expect(w.added).toEqual([
            [FLEET_METRIC.hostFailed, { reason: 'provider_refused' }],
            [FLEET_METRIC.templateBuild, { outcome: 'failed', reason: 'provider_blocked' }],
            [FLEET_METRIC.templateBuild, { outcome: 'ok', reason: 'none' }],
        ]);
    });

    it('reports the pools that take no host, by reason, and nothing for the scalable ones', () => {
        const w = world();
        w.m.poolStatuses([{ scalable: true }, { scalable: false, reason: 'breaker_open' }, { scalable: false, reason: 'breaker_open' }, { scalable: false, reason: 'cannot_start' }]);
        expect(w.read(FLEET_METRIC.poolUnscalable)).toEqual([
            { value: 2, labels: { reason: 'breaker_open' } },
            { value: 1, labels: { reason: 'cannot_start' } },
        ]);
        w.m.poolStatuses([{ scalable: true }]);
        expect(w.read(FLEET_METRIC.poolUnscalable)).toEqual([]);
    });

    it('reports a gauge only while its reading is fresh: a replica that stopped running the pass says nothing', () => {
        const w = world();
        expect(w.read(FLEET_METRIC.savedSnapshots)).toEqual([]);
        w.m.savedSnapshots(17);
        w.m.poolStatuses([{ scalable: false, reason: 'base_missing' }]);
        expect(w.read(FLEET_METRIC.savedSnapshots)).toEqual([{ value: 17, labels: {} }]);
        w.advance(FLEET_GAUGE_FRESH_MS + 1);
        expect(w.read(FLEET_METRIC.savedSnapshots)).toEqual([]);
        expect(w.read(FLEET_METRIC.poolUnscalable)).toEqual([]);
    });
});
