import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
                    .shard(tests, { shardCount: 8, shardIndex: i + 1 }, '')
                    .map((test: { file: string }) => test.file),
            );
        };
        const shards = split('/one', files);
        expect(split('/two', [...files].reverse())).toEqual(shards);
        expect(shards.flat().sort()).toEqual([...files].sort());
        expect(shards.map((shard) => shard[0])).toEqual(slow.slice(0, 8));
    });

    it('keeps database and e2e suites out of the unit workers', () => {
        const files = [
            'libs/a.spec.ts',
            'test/integration/b.spec.ts',
            'libs/c.integration.spec.ts',
            'apps/d.e2e-spec.ts',
        ];
        const tests = files.map((file) => ({
            path: join('/root', file),
            context: { config: { rootDir: '/root' } },
            file,
        }));
        const split = (kind: string) =>
            new Sequencer()
                .shard(tests, { shardCount: 1, shardIndex: 1 }, kind)
                .map((t: { file: string }) => t.file)
                .sort();
        expect(split('unit')).toEqual(files.slice(0, 1));
        expect(split('integration')).toEqual(files.slice(1).sort());
        expect(() => split('typo')).toThrow('CI_JEST_GROUP');
    });

    it('reserves the serial unit shard for the real CPU profiler', () => {
        const watchdog = 'apps/worker/src/stall-watchdog.spec.ts';
        const tests = [
            watchdog,
            ...Array.from({ length: 1000 }, (_, i) => `suite-${i}.spec.ts`),
        ].map((file) => ({
            path: join('/root', file),
            context: { config: { rootDir: '/root' } },
            file,
        }));
        const shards = [1, 2, 3, 4].map((shardIndex) =>
            new Sequencer().shard(tests, { shardCount: 4, shardIndex }, 'unit'),
        );
        expect(shards[0]).toContain(tests[0]);
        expect(shards[0].length).toBeLessThan(shards[1].length);
        expect(shards.flat()).toHaveLength(tests.length);
    });

    it('selects CodeQL languages across mixed diffs and falls back to all', () => {
        const languages = require('../../scripts/ci/codeql-languages.cjs');
        expect(languages(['apps/web/page.tsx'])).toEqual([
            'javascript-typescript',
        ]);
        expect(languages(['.github/workflows/tests.yml', 'a.py'])).toEqual([
            'actions',
            'python',
        ]);
        expect(languages(['action.yaml', 'pnpm-lock.yaml'])).toEqual([
            'actions',
            'javascript-typescript',
        ]);
        for (const files of [
            [],
            ['unknown'],
            ['apps/web/page.tsx', 'scripts/build.sh'],
            ['.github/workflows/codeql.yml'],
            ['scripts/ci/codeql-languages.cjs'],
        ])
            expect(languages(files)).toEqual([
                'actions',
                'javascript-typescript',
                'python',
            ]);
    });

    it('canonicalizes Jest timings and rejects paths outside the checkout', () => {
        const dir = mkdtempSync(join(tmpdir(), 'ci-timings-'));
        const file = join(dir, 'report.json');
        const run = (...names: string[]) => {
            writeFileSync(
                file,
                JSON.stringify({
                    testResults: names.map((name, i) => ({
                        name,
                        status: 'passed',
                        startTime: 0,
                        endTime: 1000 + i * 1000,
                    })),
                }),
            );
            return JSON.parse(
                execFileSync(
                    process.execPath,
                    ['scripts/ci/jest-timings.cjs', file],
                    { encoding: 'utf8', stdio: 'pipe' },
                ),
            );
        };
        try {
            expect(
                run(
                    'C:\\work\\kodus-ai\\test\\a.spec.ts',
                    './test/a.spec.ts',
                    '/home/runner/work/kodus-ai/kodus-ai/test/a.spec.ts',
                ).slow,
            ).toEqual({ 'test/a.spec.ts': 2000 });
            for (const invalid of [
                'C:\\other\\a.spec.ts',
                '/outside/test.ts',
                '../test.ts',
                'test\\..\\escape.ts',
            ])
                expect(() => run(invalid)).toThrow('Invalid Jest path');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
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
