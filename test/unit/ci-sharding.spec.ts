import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const Sequencer = require('../../scripts/ci/jest-sequencer.cjs');
const timings = require('../../scripts/ci/jest-timings.json');
const mutation = (...args: string[]) =>
    execFileSync(
        process.execPath,
        ['scripts/dev/mutation-shard.cjs', ...args],
        {
            encoding: 'utf8',
        },
    ).trim();

describe('CI shard planning', () => {
    it('partitions every suite exactly once across checkout roots and discovery orders', () => {
        const slow = Object.keys(timings.slow).sort(
            (a, b) => timings.slow[b] - timings.slow[a],
        );
        const files = [
            ...slow,
            ...Array.from({ length: 100 }, (_, i) => `new-${i}.spec.ts`),
        ];
        const sequencer = new Sequencer();
        const split = (rootDir: string, names: string[]) => {
            const tests = names.map((file) => ({
                path: join(rootDir, file),
                context: { config: { rootDir } },
                file,
            }));
            return Array.from({ length: 8 }, (_, i) =>
                sequencer
                    .shard(tests, { shardCount: 8, shardIndex: i + 1 })
                    .map((test: { file: string }) => test.file),
            );
        };
        const shards = split('/one', files);
        expect(split('/two', [...files].reverse())).toEqual(shards);
        expect(shards.flat().sort()).toEqual([...files].sort());
        expect(shards.map((shard) => shard[0])).toEqual(slow.slice(0, 8));
    });

    it('plans no mutation jobs without selectors and caps large diffs', () => {
        expect(mutation('--plan', '16', '')).toBe('count=0\nshards=[]');
        const many = Array.from({ length: 25 }, (_, i) => `file-${i}.ts:1-3`);
        expect(mutation('--plan', '16', ...many)).toBe(
            'count=16\nshards=[0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15]',
        );
    });

    it('counts files once and keeps all changed lines of each file together', () => {
        const selectors = ['a.ts:1-4', 'b.ts:3-3', 'a.ts:7-9'];
        expect(mutation('--plan', '16', ...selectors)).toBe(
            'count=2\nshards=[0,1]',
        );
        expect(mutation('0', '2', ...selectors)).toBe('a.ts:1-4,a.ts:7-9');
        expect(mutation('1', '2', ...selectors)).toBe('b.ts:3-3');
    });
});
