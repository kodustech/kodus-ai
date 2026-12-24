import { DEGRADE_FEATURES } from '@libs/runtime/contracts/enums';
import { RuntimeMetrics } from '@libs/runtime/telemetry';
import { MeterProvider, InMemoryMetricExporter, PeriodicExportingMetricReader, AggregationTemporality } from '@opentelemetry/sdk-metrics';

import {
    assertDegradeConfigured,
    configureDegrade,
    degrade,
    degradeReason,
    lostDegradeReports,
    observed,
    settled,
    settledCleanup,
    unconfiguredDegrades,
} from './degrade';

class DBOSWorkflowCancelledError extends Error {}

function doubles() {
    const lines: Array<{ level: string; msg: string; fields: Record<string, unknown> }> = [];
    const counted: string[] = [];
    const sinkFailures: number[] = [];
    configureDegrade({
        log: { write: (level, msg, fields = {}) => void lines.push({ level, msg, fields }) },
        metrics: { recordDegraded: (f) => void counted.push(f), recordDegradeSinkFailed: () => void sinkFailures.push(1) },
    });
    return { lines, counted, sinkFailures };
}

afterEach(() => configureDegrade(undefined));

describe('degrade', () => {
    it('counts one feature label and logs exactly one runtime.degraded line', () => {
        const d = doubles();
        degrade('claim_release', new TypeError('boom'), { runId: 'run-1', claimId: 'claim-1' });
        expect(d.counted).toEqual(['claim_release']);
        expect(d.lines).toHaveLength(1);
        expect(d.lines[0]).toMatchObject({ level: 'warn', msg: 'runtime.degraded', fields: { feature: 'claim_release', reason: 'TypeError: boom', runId: 'run-1', claimId: 'claim-1' } });
        expect(d.sinkFailures).toEqual([]);
    });

    it('returns undefined, never a promise', () => {
        doubles();
        expect(degrade('claim_release', new Error('x'))).toBeUndefined();
    });

    it('never throws when the log sink throws, and counts the sink failure once', () => {
        const sinkFailures: number[] = [];
        const counted: string[] = [];
        configureDegrade({
            log: { write: () => { throw new Error('log down'); } },
            metrics: { recordDegraded: (f) => void counted.push(f), recordDegradeSinkFailed: () => void sinkFailures.push(1) },
        });
        expect(() => degrade('suite_queue', new Error('x'))).not.toThrow();
        expect(counted).toEqual(['suite_queue']);
        expect(sinkFailures).toEqual([1]);
    });

    it('never throws when the metric sink throws, and counts the sink failure once without recursing', () => {
        const sinkFailures: number[] = [];
        const lines: unknown[] = [];
        configureDegrade({
            log: { write: (...a) => void lines.push(a) },
            metrics: { recordDegraded: () => { throw new Error('metrics down'); }, recordDegradeSinkFailed: () => void sinkFailures.push(1) },
        });
        expect(() => degrade('suite_queue', new Error('x'))).not.toThrow();
        expect(lines).toHaveLength(1);
        expect(sinkFailures).toEqual([1]);
    });

    it('survives a fallback counter that also throws', () => {
        const before = lostDegradeReports();
        configureDegrade({
            log: { write: () => { throw new Error('a'); } },
            metrics: { recordDegraded: () => { throw new Error('b'); }, recordDegradeSinkFailed: () => { throw new Error('c'); } },
        });
        expect(() => degrade('suite_queue', new Error('x'))).not.toThrow();
        expect(lostDegradeReports()).toBe(before + 1);
    });

    it('bounds the reason to 200 characters and redacts a token-shaped string', () => {
        const d = doubles();
        degrade('claim_release', new Error(`failed with Bearer abcdefghijklmnop1234 ${'x'.repeat(500)}`));
        const reason = d.lines[0].fields.reason as string;
        expect(reason.length).toBeLessThanOrEqual(200);
        expect(reason).not.toContain('abcdefghijklmnop1234');
        expect(reason).toContain('[redacted:bearer]');
        expect(degradeReason('x'.repeat(400)).length).toBe(200);
    });

    it('is a silent no-op when unconfigured, and production wiring asserts it was configured', () => {
        expect(() => degrade('claim_release', new Error('x'))).not.toThrow();
        expect(() => assertDegradeConfigured()).toThrow(/not configured/);
        doubles();
        expect(() => assertDegradeConfigured()).not.toThrow();
    });
});

describe('degrade before configure', () => {
    it('tallies degrades seen before configuration and replays them when sinks are wired', () => {
        degrade('claim_release', new Error('early'));
        degrade('claim_release', new Error('early'));
        expect(unconfiguredDegrades()).toBe(2);
        expect(() => assertDegradeConfigured()).toThrow(/2 degrades already seen/);
        const d = doubles();
        expect(unconfiguredDegrades()).toBe(0);
        expect(d.counted).toEqual(['claim_release', 'claim_release']);
        expect(d.lines).toEqual([{ level: 'warn', msg: 'runtime.degraded.before_configure', fields: { feature: 'claim_release', count: 2 } }]);
    });
});

describe('the runtime.degraded metric', () => {
    async function collect(feature: string) {
        const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
        const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 });
        const provider = new MeterProvider({ readers: [reader] });
        new RuntimeMetrics(provider.getMeter('test')).recordDegraded(feature);
        await reader.forceFlush();
        const points = exporter.getMetrics().flatMap((m) => m.scopeMetrics.flatMap((s) => s.metrics)).filter((m) => m.descriptor.name === 'runtime.degraded').flatMap((m) => m.dataPoints as Array<{ attributes: unknown }>);
        await provider.shutdown();
        return points.map((p) => p.attributes);
    }

    it('carries exactly one label, feature', async () => {
        expect(await collect('image_store_grant')).toEqual([{ feature: 'image_store_grant' }]);
    });

    it('records a feature outside the tuple as other', async () => {
        expect(await collect('invented_feature')).toEqual([{ feature: 'other' }]);
    });

    it('knows every feature of the tuple', async () => {
        for (const f of DEGRADE_FEATURES) expect(await collect(f)).toEqual([{ feature: f }]);
    });
});

describe('settled', () => {
    it('returns the value of a resolved promise', async () => {
        doubles();
        await expect(settled(Promise.resolve(7), 'phase_estimates')).resolves.toBe(7);
    });

    it('counts a rejection and returns the fallback', async () => {
        const d = doubles();
        await expect(settled(Promise.reject(new Error('x')), 'phase_estimates', undefined, 5)).resolves.toBe(5);
        await expect(settled(Promise.reject(new Error('x')), 'phase_estimates')).resolves.toBeUndefined();
        expect(d.counted).toEqual(['phase_estimates', 'phase_estimates']);
    });

    it('rethrows a cancellation unchanged and does not count it', async () => {
        const d = doubles();
        const cancel = new DBOSWorkflowCancelledError('cancelled');
        await expect(settled(Promise.reject(cancel), 'phase_estimates')).rejects.toBe(cancel);
        expect(d.counted).toEqual([]);
    });
});

describe('settledCleanup', () => {
    it('counts and swallows a cancellation too, so the cleanup after it still runs', async () => {
        const d = doubles();
        const released: string[] = [];
        const release = (id: string) => (id === 'a' ? Promise.reject(new DBOSWorkflowCancelledError('cancelled')) : Promise.resolve(void released.push(id)));
        for (const id of ['a', 'b', 'c']) await settledCleanup(release(id), 'claim_release', { claimId: id });
        expect(released).toEqual(['b', 'c']);
        expect(d.counted).toEqual(['claim_release']);
    });

    it('returns the fallback for any rejection', async () => {
        doubles();
        await expect(settledCleanup(Promise.reject(new Error('x')), 'suite_cleanup', undefined, [])).resolves.toEqual([]);
    });
});

describe('observed', () => {
    it('never rejects and leaves the original promise rejecting for its own consumer', async () => {
        const p = Promise.reject(new Error('delivered elsewhere'));
        await expect(observed(p)).resolves.toBeUndefined();
        await expect(p).rejects.toThrow('delivered elsewhere');
    });

    it('passes a value through', async () => {
        await expect(observed(Promise.resolve(3))).resolves.toBe(3);
    });
});
