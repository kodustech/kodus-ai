import { execFile } from 'child_process';
import { join } from 'path';
import { constants } from 'perf_hooks';
import { promisify } from 'util';

import {
    createMemoryWindow,
    gcRecordsOf,
    startMemorySampler,
} from './memory-sampler';

const MB = 1024 * 1024;

const usage = {
    rss: 3000 * MB,
    heapUsed: 2000 * MB,
    heapTotal: 2500 * MB,
    external: 100 * MB,
    arrayBuffers: 40 * MB,
} as NodeJS.MemoryUsage;

const sources = {
    memoryUsage: () => usage,
    heapLimit: () => 8192 * MB,
};

describe('memory window', () => {
    it('adds up the pauses and counts the full collections of the window', () => {
        const w = createMemoryWindow(sources);

        const out = w.take([
            { major: false, costMs: 2 },
            { major: true, costMs: 40 },
            { major: true, costMs: 60 },
        ]);

        expect(out).toEqual({
            rssMb: 3000,
            heapUsedMb: 2000,
            heapTotalMb: 2500,
            heapLimitMb: 8192,
            externalMb: 100,
            arrayBuffersMb: 40,
            heapAfterMajorGcMb: null,
            heapAfterMajorGcMinMb: null,
            majorGcs: 2,
            gcPauseMs: 102,
            gcMaxPauseMs: 60,
        });
    });

    it('starts each window fresh and reports the unmeasured heap as null, not zero', () => {
        const w = createMemoryWindow(sources);
        w.take([{ major: true, costMs: 10 }]);

        expect(w.take([])).toEqual({
            rssMb: 3000,
            heapUsedMb: 2000,
            heapTotalMb: 2500,
            heapLimitMb: 8192,
            externalMb: 100,
            arrayBuffersMb: 40,
            heapAfterMajorGcMb: null,
            heapAfterMajorGcMinMb: null,
            majorGcs: 0,
            gcPauseMs: 0,
            gcMaxPauseMs: 0,
        });
    });
});

describe('gcRecordsOf', () => {
    it('reads the kind and the pause of each collection', () => {
        expect(
            gcRecordsOf([
                {
                    duration: 1.5,
                    detail: { kind: constants.NODE_PERFORMANCE_GC_MINOR },
                },
                {
                    duration: 42,
                    detail: { kind: constants.NODE_PERFORMANCE_GC_MAJOR },
                },
            ]),
        ).toEqual([
            { major: false, costMs: 1.5 },
            { major: true, costMs: 42 },
        ]);
    });
});

describe('startMemorySampler', () => {
    it('reads the collections V8 records in a real process', async () => {
        const sampler = startMemorySampler();
        sampler.take(); // start a clean window
        // Churn short-lived arrays: young-generation collections are certain.
        for (let r = 0; r < 30; r++) {
            const garbage: number[][] = [];
            for (let i = 0; i < 20; i++) garbage.push(new Array(2e5).fill(r));
            await new Promise((resolve) => setImmediate(resolve));
        }
        const w = sampler.take();
        sampler.stop();

        expect(w.gcPauseMs + w.gcMaxPauseMs).toBeGreaterThan(0);
        // Real readings, not zeros. RSS is not compared with the heap: on macOS compressed or swapped pages leave the
        // resident set, so a big heap can read above it (1663 MB RSS beside a 2196 MB heap in a loaded jest shard).
        expect(w.rssMb).toBeGreaterThan(0);
        expect(w.heapUsedMb).toBeGreaterThan(0);
    });

    // A process of its own: RSS is per process, and forcing minor collections
    // needs --expose-gc. Node runs the sampler's TypeScript as it is.
    it.each(['idle', 'workload'])(
        'does not grow the RSS over repeated windows (%s)',
        async (mode) => {
            const script = `
                const { startMemorySampler } = await import(process.argv[1]);
                const sampler = startMemorySampler();
                let sink, first = 0, peak = 0;
                for (let w = 1; w <= 100; w++) {
                    for (let g = 0; g < 4; g++) {
                        if (process.argv[2] === 'workload')
                            for (let i = 0; i < 200; i++)
                                sink = Array.from({ length: 50 }, (_, j) => ({ j }));
                        globalThis.gc({ type: 'minor' });
                        await new Promise(setImmediate);
                    }
                    const { rssMb } = sampler.take();
                    if (w === 20) first = rssMb;
                    peak = Math.max(peak, rssMb);
                }
                sampler.stop();
                console.log(JSON.stringify({ first, peak }));
            `;
            const { stdout } = await promisify(execFile)(process.execPath, [
                '--expose-gc',
                '--max-old-space-size=128',
                '--input-type=module',
                '-e',
                script,
                join(__dirname, 'memory-sampler.ts'),
                mode,
            ]);
            const { first, peak } = JSON.parse(stdout);

            // One profiler per window grew it by about 165 MB here.
            expect(first).toBeGreaterThan(0);
            expect(peak - first).toBeLessThan(60);
        },
        60_000,
    );
});
