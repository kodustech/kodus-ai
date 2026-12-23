// Pass one or more complete runs of downloaded jest-results-* artifacts:
// node scripts/ci/jest-timings.cjs /tmp/runs/*/jest-results-*/jest-results.json > scripts/ci/jest-timings.json
const fs = require('node:fs');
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
        const name = result.name.split('kodus-ai/').at(-1);
        const ms = result.endTime - result.startTime;
        if (name.startsWith('/') || !Number.isFinite(ms) || ms <= 0)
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
    if (ms >= 3000) slow[file] = ms;
    else rest.push(ms);
}
// Account for the aggregate work of the many short suites with one weight.
const defaultMs = rest.length
    ? Math.round(rest.reduce((a, b) => a + b, 0) / rest.length)
    : 500;
console.log(JSON.stringify({ defaultMs, slow }, null, 4));
