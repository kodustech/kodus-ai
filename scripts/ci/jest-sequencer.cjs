// All shards must read the same snapshot, independent of local Jest caches,
// absolute checkout paths, file discovery order and runner locale.
const { default: Sequencer } = require('@jest/test-sequencer');
const path = require('node:path');
const timings = require('./jest-timings.json');

module.exports = class BalancedSequencer extends Sequencer {
    shard(
        tests,
        { shardIndex, shardCount },
        group = process.env.CI_JEST_GROUP,
    ) {
        if (group && !['unit', 'integration'].includes(group))
            throw new Error('Unknown CI_JEST_GROUP');
        // The watchdog profiles deliberate stalls. Its runner has one worker
        // so another suite cannot compete for CPU during the capture.
        const shards = Array.from({ length: shardCount }, (_, index) => ({
            workers: group === 'unit' && index !== 0 ? 2 : 1,
            ms: 0,
            tests: [],
        }));
        const ranked = tests.map((test) => {
            const file = path
                .relative(test.context.config.rootDir, test.path)
                .split(path.sep)
                .join('/');
            return { test, file, ms: timings.slow[file] ?? timings.defaultMs };
        });
        ranked.sort(
            (a, b) =>
                b.ms - a.ms || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0),
        );
        for (const { test, ms, file } of ranked) {
            const integration =
                file.startsWith('test/integration/') ||
                /\.(integration\.spec|e2e-spec)\.tsx?$/.test(file);
            if (group && group !== (integration ? 'integration' : 'unit'))
                continue;
            const target =
                group === 'unit' &&
                file === 'apps/worker/src/stall-watchdog.spec.ts'
                    ? shards[0]
                    : shards.reduce((best, next) =>
                          next.ms / next.workers < best.ms / best.workers
                              ? next
                              : best,
                      );
            target.tests.push(test);
            target.ms += ms;
        }
        return shards[shardIndex - 1].tests;
    }
};
