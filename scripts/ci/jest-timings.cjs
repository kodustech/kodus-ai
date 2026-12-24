// Pass one or more complete runs of downloaded jest-results-* artifacts:
// node scripts/ci/jest-timings.cjs /tmp/runs/*/jest-results-*/jest-results.json > scripts/ci/jest-timings.json
const fs = require('node:fs');
const path = require('node:path');

function repoPath(input) {
    const file = input.replaceAll('\\', '/');
    if (file.split('/').includes('..')) throw new Error('Invalid Jest path');
    const normalized = path.posix.normalize(file);
    const root = process.cwd().replaceAll('\\', '/') + '/';
    const name = normalized.startsWith(root)
        ? normalized.slice(root.length)
        : path.win32.isAbsolute(file)
          ? normalized.replace(/^.*\/kodus-ai\//, '')
          : normalized;
    if (
        !name ||
        name === '.' ||
        name.endsWith('/') ||
        path.win32.isAbsolute(name) ||
        name.includes(':')
    )
        throw new Error('Invalid Jest path');
    return name;
}

const history = new Map();
const median = (values) => {
    values.sort((a, b) => a - b);
    return Math.round(
        (values[Math.floor((values.length - 1) / 2)] +
            values[Math.floor(values.length / 2)]) /
            2,
    );
};
for (const file of process.argv.slice(2)) {
    for (const result of JSON.parse(fs.readFileSync(file, 'utf8'))
        .testResults) {
        if (result.status !== 'passed') continue;
        const name = repoPath(result.name);
        const ms = result.endTime - result.startTime;
        if (!Number.isFinite(ms) || ms <= 0)
            throw new Error('Invalid Jest result');
        if (!history.has(name)) history.set(name, []);
        history.get(name).push(ms);
    }
}
if (!history.size) throw new Error('No passing suites');
const slow = {};
const rest = [];
for (const file of [...history.keys()].sort()) {
    const ms = median(history.get(file));
    if (ms >= 1000) slow[file] = ms;
    else rest.push(ms);
}
// Account for the aggregate work of the many short suites with one weight.
const defaultMs = rest.length
    ? Math.round(rest.reduce((a, b) => a + b, 0) / rest.length)
    : 500;
console.log(JSON.stringify({ defaultMs, slow }, null, 4));
