import { constants, PerformanceObserver } from 'perf_hooks';
import { getHeapStatistics } from 'v8';

/**
 * What the worker holds in memory over one window, to size how many reviews
 * fit in a process. RSS and heapUsed alone overstate the live set: V8 lets
 * the heap grow up to --max-old-space-size before collecting.
 */
export interface MemoryWindow {
    rssMb: number;
    heapUsedMb: number;
    heapTotalMb: number;
    heapLimitMb: number;
    externalMb: number;
    arrayBuffersMb: number;
    /**
     * Not available: always null, never zero. Only V8's GC profiler sizes the
     * heap inside the collection, and it cannot be used here (see
     * `startMemorySampler`).
     */
    heapAfterMajorGcMb: null;
    heapAfterMajorGcMinMb: null;
    majorGcs: number;
    gcPauseMs: number;
    gcMaxPauseMs: number;
}

/** One collection as the window needs it. */
export interface GcRecord {
    major: boolean;
    /** Time the collection took, in ms. */
    costMs: number;
}

export interface MemoryWindowSources {
    memoryUsage: () => NodeJS.MemoryUsage;
    heapLimit: () => number;
}

const MB = 1024 * 1024;
const mb = (bytes: number) => Math.round(bytes / MB);

/** The window's arithmetic, apart from the observer so it can be tested. */
export function createMemoryWindow(sources: MemoryWindowSources) {
    return {
        take(gcs: GcRecord[]): MemoryWindow {
            let majorGcs = 0;
            let pauseMs = 0;
            let maxPauseMs = 0;
            for (const gc of gcs) {
                pauseMs += gc.costMs;
                maxPauseMs = Math.max(maxPauseMs, gc.costMs);
                if (gc.major) majorGcs++;
            }
            const m = sources.memoryUsage();
            return {
                rssMb: mb(m.rss),
                heapUsedMb: mb(m.heapUsed),
                heapTotalMb: mb(m.heapTotal),
                heapLimitMb: mb(sources.heapLimit()),
                externalMb: mb(m.external),
                arrayBuffersMb: mb(m.arrayBuffers),
                heapAfterMajorGcMb: null,
                heapAfterMajorGcMinMb: null,
                majorGcs,
                gcPauseMs: Math.round(pauseMs),
                gcMaxPauseMs: Math.round(maxPauseMs),
            };
        },
    };
}

/** The `gc` performance entries to the records the window reads. */
export function gcRecordsOf(
    entries: Array<{ duration: number; detail?: unknown }>,
): GcRecord[] {
    return entries.map((entry) => ({
        major:
            (entry.detail as { kind?: number } | undefined)?.kind ===
            constants.NODE_PERFORMANCE_GC_MAJOR,
        costMs: entry.duration,
    }));
}

/**
 * Starts observing GC; `take()` returns the window since the last call and
 * starts the next one. One record per collection is kept until `take()`
 * drains it, so the window length bounds its memory.
 *
 * Do not go back to `v8.GCProfiler`: a stopped profiler keeps its GC
 * callbacks, and appends to a native buffer on every collection, until a full
 * GC collects the profiler (nodejs/node#67790). One profiler per window grew
 * the worker's RSS for hours while its heap stayed flat.
 */
export function startMemorySampler(): {
    take: () => MemoryWindow;
    stop: () => void;
} {
    const window = createMemoryWindow({
        memoryUsage: () => process.memoryUsage(),
        heapLimit: () => getHeapStatistics().heap_size_limit,
    });
    let records: GcRecord[] = [];
    const observer = new PerformanceObserver((list) => {
        records.push(...gcRecordsOf(list.getEntries()));
    });
    observer.observe({ entryTypes: ['gc'] });

    return {
        take: () => {
            // Entries recorded but not delivered to the callback yet.
            records.push(...gcRecordsOf(observer.takeRecords()));
            const taken = records;
            records = [];
            return window.take(taken);
        },
        stop: () => observer.disconnect(),
    };
}
