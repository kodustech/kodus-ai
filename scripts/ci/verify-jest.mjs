import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { summarizeJest } from '../runtime-validation/harness.mjs';

const dir = process.argv[2];
const read = (...parts) => JSON.parse(readFileSync(join(...parts), 'utf8'));
const expected = read(dir, 'jest-results-unit-1', 'jest-inventory.json');
const shards = readdirSync(dir);
if (shards.length !== 6 || !expected.length)
    throw new Error('Incomplete Jest run');
const suites = shards.flatMap((shard) => {
    const { testResults } = read(dir, shard, 'jest-results.json');
    if (!testResults.length) throw new Error(`Empty shard: ${shard}`);
    return testResults;
});
const missing = new Set(expected);
for (const suite of suites) {
    if (!missing.delete(suite.name))
        throw new Error(`Unexpected or duplicate: ${suite.name}`);
}
if (missing.size) throw new Error(`Missing suites: ${[...missing].join(', ')}`);

// Preserve the Runtime harness's exact-path and assertion checks on shared results.
const { unit, 'planner-host': host } = read(
    'scripts/runtime-validation/inventory.json',
).layers;
const selected = new Set([...unit, ...host]);
const testResults = suites.filter((s) =>
    selected.has(relative(process.cwd(), s.name)),
);
const runtime = summarizeJest({ testResults }, [...selected], process.cwd());
console.log(JSON.stringify({ suites: suites.length, runtime }, null, 2));
