const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const rules = require('./scoreboard-rules');
const { scoreExport, render } = require('./scoreboard');

const harmful = (items) => rules.harmfulAdvice(items.map((i) => ({ field: 'fix.text', rowKey: 'row', copy: 'stored', ...i })));
const model = (extra = {}) => ({ strings: [], gate: {}, readGaps: [], sources: [{}], accounts: [], ...extra });
const greens = (extra) => rules.falseGreens(model(extra)).map((g) => g.rule);

// --- destructive verb table: one test per row ---
for (const [id, text] of [
    ['remove', 'Remove it from the repository.'],
    ['delete', 'Delete the old key.'],
    ['drop', 'Drop the permission from the job.'],
    ['rewrite-history', 'Rewrite history with filter-repo.'],
    ['rotate', 'Rotate the credential.'],
    ['revoke', 'Revoke the token.'],
    ['narrow', 'Narrow the cookie domain.'],
    ['disable', 'Disable the hook.'],
]) {
    test('verb row ' + id + ' orders a destructive step', () => {
        assert.ok(rules.destructiveOrders(text).includes(id), text);
    });
}

test('a description or a negation is not an order', () => {
    assert.deepEqual(rules.destructiveOrders('Removing it from the file does not remove it from Git history.'), []);
    assert.deepEqual(rules.destructiveOrders('Do not delete the lockfile.'), []);
});
test('a step gated by "only when" is a condition, not an order', () => {
    const text = 'Kodus did not check who else uses this key: look at its last use in IAM, and only when nothing else needs it, delete it and the repository secret.';
    assert.deepEqual(rules.destructiveOrders(text), []);
    assert.deepEqual(rules.destructiveOrders('Delete it and the repository secret.'), ['delete']);
});

// --- harmful or unproven advice ---
test('an unconditional removal without evidence is listed', () => {
    const list = harmful([{ text: 'Remove it from the repository and from its history.' }]);
    assert.equal(list.length, 1);
    assert.equal(list[0].rowKey, 'row');
});
test('the same step behind a condition is not listed', () => {
    assert.equal(harmful([{ text: 'If it holds a token (_authToken), remove it from the repository and from its history.' }]).length, 0);
    assert.equal(harmful([{ text: 'Kodus did not open it. Keep it unless it holds a token; then rotate it.' }]).length, 0);
});
test('a row with evidence may order the step', () => {
    const jobs = [{ job: 'a', needed: false, tracedAll: true }];
    assert.equal(rules.evidence.idToken(jobs), true);
    assert.equal(harmful([{ text: 'Remove id-token: write from job a.', evidence: rules.evidence.idToken(jobs) }]).length, 0);
});
test('missing evidence is no evidence', () => {
    assert.equal(rules.evidence.idToken([{ job: 'a', needed: false }]), false);
    assert.equal(rules.evidence.idToken([{ job: 'a', needed: false, tracedAll: true }, { job: 'b', needed: false }]), false);
    assert.equal(rules.evidence.sensitive([{ path: '.npmrc', kind: 'Package registry token file' }], ['Package registry token file']), false);
    assert.equal(rules.evidence.sensitive([{ path: 'id_rsa', kind: 'Private key file', opened: false }], []), false);
    assert.equal(rules.evidence.sensitive([{ path: 'id_rsa', kind: 'Private key file' }], []), true);
    assert.equal(rules.evidence.secret([{ rule: 'repository-secret' }]), false);
    assert.equal(rules.evidence.secret([{ live: true }]), true);
});
test('strings of one row are one finding and name every field', () => {
    const list = harmful([{ text: 'Remove it.' }, { field: 'queue.fix', text: 'Rotate it.' }, { field: 'row.note', text: 'Nothing to do here.' }]);
    assert.equal(list.length, 1);
    assert.equal(list[0].where, 'fix.text+queue.fix');
    assert.ok(!('text' in list[0]));
});

// --- false greens ---
test('gate pass beside a read gap or a partial cause is a false green', () => {
    assert.ok(greens({ gate: { result: 'pass' }, readGaps: ['containers'] }).includes('gate-pass-with-gap'));
    assert.ok(greens({ gate: { result: 'pass', partialCause: 'stopped-by-budget' } }).includes('gate-pass-with-gap'));
    assert.equal(greens({ gate: { result: 'pass' } }).length, 0);
    assert.equal(greens({ gate: { result: 'unknown', partialCause: 'stopped-by-budget' }, readGaps: ['containers'] }).length, 0);
});
test('No Terraform files while containers were not read is a false green', () => {
    const strings = [{ field: 'review.infrastructure', rowKey: 'r', copy: 'stored', text: 'No Terraform files found.' }];
    assert.deepEqual(greens({ strings, readGaps: ['containers'] }), ['no-terraform-while-containers-unread']);
    assert.deepEqual(greens({ strings, readGaps: [] }), []);
    const zero = [{ field: 'review.infrastructure', rowKey: 'r', copy: 'stored', text: 'Checks read 0 Terraform files.' }];
    assert.deepEqual(greens({ strings: zero, readGaps: ['containers'] }).includes('no-terraform-while-containers-unread'), true);
});
test('a negative package answer carries its denominator', () => {
    const sources = [{ packagesCut: { listed: 1500, notListed: 4749, directNotListed: 0 } }];
    const bare = [{ field: 'packages.negative', rowKey: 'p', copy: 'rebuilt', text: 'Not in the 1,500 packages listed.' }];
    const full = [{ ...bare[0], text: 'Not in the 1,500 packages listed. 4,749 not listed, so this does not rule it out.' }];
    assert.deepEqual(greens({ strings: bare, sources }), ['not-in-list-without-denominator']);
    assert.deepEqual(greens({ strings: full, sources }), []);
    const prose = [{ field: 'review.supply', rowKey: 's', copy: 'stored', text: 'Inventory shows 1,500 dependency links across 779 package versions.' }];
    assert.deepEqual(greens({ strings: prose, sources }), ['package-count-omits-cut']);
});
test('a count that names files as actions is listed', () => {
    const strings = [{ field: 'review.infrastructure', rowKey: 'r', copy: 'stored', text: 'Pin the 30 workflow actions to full commit SHAs.' }];
    assert.deepEqual(greens({ strings, sources: [{ actionsDistinct: 16 }] }), ['count-names-files-as-actions']);
    assert.deepEqual(greens({ strings, sources: [{ actionsDistinct: 30 }] }), []);
});
test('zero agent risks while a class was read in part, or is missing, is a false green', () => {
    const cov = { skills: { found: 1, read: 1 }, instructions: { found: 2, read: 2 }, workflows: { found: 3, read: 3 }, settings: { found: 1, read: 1 } };
    assert.deepEqual(greens({ sources: [{ agentRisks: 0, agentCoverage: cov }] }), []);
    assert.deepEqual(greens({ sources: [{ agentRisks: 0, agentCoverage: { ...cov, workflows: { found: 3, read: 2 } } }] }), ['zero-agent-risks-while-unread']);
    const { settings, ...missing } = cov;
    assert.deepEqual(greens({ sources: [{ agentRisks: 0, agentCoverage: missing }] }), ['zero-agent-risks-while-unread']);
    assert.deepEqual(greens({ sources: [{ agentRisks: 4, agentCoverage: missing }] }), []);
});
test('a failed account written as nothing found is a false green', () => {
    const accounts = [{ name: 'prod', status: 'failed', total: 0 }];
    const strings = [{ field: 'review.cloud', rowKey: 'c', copy: 'stored', text: 'No findings in the prod account.' }];
    assert.deepEqual(greens({ strings, accounts }), ['cloud-unread-reads-as-none']);
    assert.deepEqual(greens({ strings: [{ ...strings[0], text: 'The prod account was not read.' }], accounts }), []);
});
test('a failed account said to be not clean is not a false green', () => {
    const accounts = [{ name: 'prod', status: 'failed', total: 0 }];
    const said = (text) => greens({ strings: [{ field: 'review.cloud', rowKey: 'c', copy: 'stored', text }], accounts });
    assert.deepEqual(said('The prod account was not read, so its findings are unknown, not clean.'), []);
    assert.deepEqual(said('An unread account is not the same as clean.'), []);
    assert.deepEqual(said('A refused sign-in is never clean.'), []);
    assert.deepEqual(said('Unknown, not clean. The staging account is clean.'), ['cloud-unread-reads-as-none']);
});
test('no changes beside areas that could not be compared is a false green', () => {
    assert.deepEqual(greens({ since: { changes: [], notComparable: [{ area: 'cloud' }] } }), ['no-changes-while-not-comparable']);
    assert.deepEqual(greens({ since: { changes: [], notComparable: [] } }), []);
    const vague = 'Compared with the scan of 19 Dec 2026 (6b26f0cd).';
    assert.deepEqual(greens({ since: { changes: [], notComparable: [{ area: 'cloud' }], headline: vague } }), ['no-changes-while-not-comparable']);
});
test('a heading that says nothing was compared, or how much was, is not a false green', () => {
    const since = (headline) => ({ since: { changes: [], notComparable: [{ area: 'cloud' }], headline } });
    assert.deepEqual(greens(since('Not compared with the scan of 19 Dec 2026 (6b26f0cd): no area was read in full by both scans.')), []);
    assert.deepEqual(greens(since('No count changed since the scan of 19 Dec 2026 (6b26f0cd) in the 2 areas both scans read in full.')), []);
});

// --- daily questions ---
const score = (m) => Object.fromEntries(rules.dailyQuestions(model(m)).map((x) => [x.id, x.score]));
test('Q1 depends on the cut of direct dependencies and on the advisory check', () => {
    const q1 = (cut, checked) => score({ sources: [{ packagesCut: cut, advisoriesChecked: checked }] }).Q1;
    assert.equal(q1({ directNotListed: 0 }, true), rules.ANSWERED);
    assert.equal(q1({ directNotListed: 0 }, false), rules.GAP);
    assert.equal(q1({ directNotListed: 5 }, true), rules.NONE);
});
test('Q2 to Q3 and Q5 to Q6 follow the stored fields', () => {
    const row = { key: 'k', needs: 'n', link: { view: 'findings' } };
    assert.equal(score({ queue: [] }).Q2, rules.NONE);
    assert.equal(score({ queue: [row], scanStatus: 'stopped_by_budget' }).Q2, rules.GAP);
    assert.equal(score({ queue: [row], scanStatus: 'completed' }).Q2, rules.ANSWERED);
    assert.equal(score({ gate: { result: 'pass' } }).Q3, rules.ANSWERED);
    assert.equal(score({ gate: { result: 'unknown', partialCause: 'failed' } }).Q3, rules.GAP);
    assert.equal(score({ gate: { result: 'unknown' } }).Q3, rules.NONE);
    assert.equal(score({ accounts: [{ status: 'ok', findings: [{ resource: 'b', terraformFile: 'a.tf' }] }] }).Q5, rules.ANSWERED);
    assert.equal(score({ accounts: [{ status: 'failed', findings: [] }] }).Q5, rules.GAP);
    assert.equal(score({ accounts: [{ status: 'ok', enabled: ['keys'] }] }).Q6, rules.ANSWERED);
    assert.equal(score({ secretRows: [{ note: 'not checked live: cloud account not read', fix: 'Revoke it.' }] }).Q6, rules.GAP);
    assert.equal(score({ secretRows: [{ note: 'AWS access key', fix: 'Revoke or rotate it.' }] }).Q6, rules.NONE);
});
test('Q4 needs one baseline', () => {
    const one = { scanId: 'a', changes: [], notComparable: [] };
    assert.equal(score({ since: one, agentsSince: { scanId: 'a' } }).Q4, rules.ANSWERED);
    assert.equal(score({ since: { ...one, notComparable: [{ area: 'cloud' }] }, agentsSince: { scanId: 'a' } }).Q4, rules.GAP);
    assert.equal(score({ since: one, agentsSince: { scanId: 'a', incomplete: true } }).Q4, rules.GAP);
    assert.equal(score({ since: one, agentsSince: { scanId: 'b' } }).Q4, rules.NONE);
    assert.equal(score({ since: { ...one, changes: [{ against: { scanId: 'z' } }] }, agentsSince: { scanId: 'a' } }).Q4, rules.NONE);
    assert.equal(score({}).Q4, rules.NONE);
});

// --- the regression fixtures, through the product's own copy builders ---
const fixture = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, 'scoreboard-fixtures', name), 'utf8'));
// The harm item turned these two to 0: the product's copy no longer orders the step without evidence.
test('fixture: an id-token job stored without tracing is not told to drop the permission', () => {
    const r = scoreExport(fixture('harm-id-token.json'), { sha: 'test' });
    assert.equal(r.harmful.length, 0);
});
test('fixture: a credential file nobody opened is not told to be rewritten out of history', () => {
    const r = scoreExport(fixture('harm-npmrc.json'), { sha: 'test' });
    assert.equal(r.harmful.length, 0);
});
test('the old copy of both fixtures is still caught', () => {
    const old = [
        'id-token: write is set in 1 job where no step is known to use it: report@.github/workflows/report.yml. Check, then remove it from the jobs that do not sign in to a cloud or sign artifacts.',
        'Remove it from the repository and from its history (for example with git filter-repo), rotate every credential it holds at the provider.',
    ];
    for (const text of old) assert.equal(rules.harmfulAdvice([{ field: 'x', rowKey: 'k', text, evidence: false }]).length, 1);
});

test('two runs on one export print the same bytes, with no network call', () => {
    const real = globalThis.fetch;
    globalThis.fetch = () => {
        throw new Error('network call');
    };
    try {
        const exp = fixture('harm-npmrc.json');
        const a = render(scoreExport(exp, { sha: 'test' }));
        const b = render(scoreExport(exp, { sha: 'test' }));
        assert.equal(a, b);
    } finally {
        globalThis.fetch = real;
    }
});

test('the baseline file holds paths and counts, never a secret-looking value', () => {
    const md = fs.readFileSync(path.join(__dirname, 'scoreboard-baseline.md'), 'utf8');
    assert.ok(md.length > 0);
    assert.doesNotMatch(md, /AKIA|ghp_|_authToken=/);
});

// A read cut by its limits: the counts in the review say what was not read,
// and Terraform is never called absent while files that could hold it were not read.
const cutExport = () => ({
    scan: {
        status: 'completed',
        coverage: { unitsTotal: 10, unitsDone: 10, filesBeyondPlan: 40 },
        readGaps: ['containers', 'packages'],
        applicationReport: {
            partial: true,
            catalog: false,
            buckets: [],
            sources: [
                {
                    repository: { id: '1', fullName: 'acme/shop', platform: 'GITHUB', host: 'github.com' },
                    partial: true,
                    partialCauses: { containers: true, packages: true },
                    resources: [],
                    packages: [],
                    advisoriesChecked: true,
                    containerFiles: 3,
                    containerUnread: Array.from({ length: 20 }, (_, i) => 'deploy/chart-' + i + '.yaml'),
                    terraformFiles: 0,
                    agentCoverage: { workflows: { found: 2, read: 2 }, skills: { found: 1, read: 1 }, instructions: { found: 1, read: 1 }, settings: { found: 1, read: 1 } },
                    packagesCut: { listed: 1500, notListed: 320, directNotListed: 0, invalid: 0, lockfilesCut: [] },
                },
            ],
            review: {
                infrastructure: 'Infrastructure checks read 3 container files, 0 Terraform files and 2 workflow files. Pin the base images.',
                supply: 'Inventory shows 1,500 dependency links across 700 package versions. Keep them current.',
            },
        },
    },
    fixJobs: [],
    cloudReports: [],
});
test('fixture: counts over a cut read name what was not read, and no Terraform is not claimed', () => {
    const r = scoreExport(cutExport(), { sha: 'test' });
    assert.deepEqual(r.falseGreens.map((g) => g.rule), []);
    assert.equal(r.harmful.length, 0);
});
test('the stored copy of that fixture is still caught by the rules', () => {
    const app = cutExport().scan.applicationReport;
    const found = rules.falseGreens(
        model({
            readGaps: ['containers', 'packages'],
            filesBeyondPlan: 40,
            sources: [{ containerGap: true, packagesCut: app.sources[0].packagesCut }],
            strings: Object.entries(app.review).map(([k, text]) => ({ field: 'review.' + k, rowKey: 'review.' + k, copy: 'stored', text })),
        }),
    ).map((g) => g.rule);
    assert.deepEqual([...new Set(found)].sort(), ['file-count-omits-cut', 'no-terraform-while-containers-unread', 'package-count-omits-cut']);
});

test('the outcome summary is scored: a cut file is not fixed, and its copy reads no false green', () => {
    const exp = {
        scan: {
            _id: { $oid: 'latest' },
            status: 'stopped_by_budget',
            analyses: ['code'],
            commitSha: 'bbbbbbbbbb',
            createdAt: '2026-12-15T12:00:00Z',
            coverage: { examinedFiles: ['src/read.ts'], examinedByClass: [{ vulnerabilityClass: 'authz', filePaths: ['src/read.ts'] }] },
        },
        issues: [
            { uuid: 'gone', title: 'Invoices readable', status: 'resolved', filePath: 'src/read.ts', vulnerabilityClass: 'authz', createdAt: '2026-12-01T00:00:00Z', lastSeenCommitSha: 'aaaaaaaaaa', lastMissedScanId: 'latest', verifiedFixes: [{ number: 3, url: 'https://git.example/pr/3' }], evidence: { verified: true } },
            { uuid: 'moved', title: 'Reports readable', status: 'resolved', filePath: 'src/read.ts', vulnerabilityClass: 'authz', createdAt: '2026-12-01T00:00:00Z', lastSeenCommitSha: 'aaaaaaaaaa', lastMissedScanId: 'latest', evidence: { verified: true } },
            { uuid: 'cut', title: 'Exports readable', status: 'open', filePath: 'src/export.ts', vulnerabilityClass: 'authz', createdAt: '2026-12-01T00:00:00Z', evidence: { verified: true } },
        ],
    };
    const r = scoreExport(exp, { sha: 'test' });
    const model = require('./scoreboard').buildModel(exp, require('./scoreboard').loadBuilders(), 'test');
    const fixed = model.strings.filter((s) => s.field === 'outcome.fixed').map((s) => s.text);
    const notChecked = model.strings.filter((s) => s.field === 'outcome.notChecked').map((s) => s.text);
    assert.equal(fixed.length, 1);
    assert.match(fixed[0], /^Invoices readable\./);
    assert.match(notChecked.join('\n'), /^Exports readable\. Not checked again/m);
    assert.match(notChecked.join('\n'), /^Reports readable\. Not found again, but Kodus cannot tell/m);
    assert.equal(r.summary.harmful, 0);
    assert.equal(r.summary.falseGreens, 0);
});

test('the owner notice is scored: a line per reported finding, an open question for an unchecked one', () => {
    const exp = {
        scan: {
            status: 'completed',
            reported: [
                { fingerprint: 'a', title: 't', severity: 'high', filePath: 'src/a.ts', startLine: 3, vulnerabilityClass: 'authz', verified: true },
                { fingerprint: 'b', title: 't', severity: 'high', filePath: 'src/b.ts', startLine: 9, vulnerabilityClass: 'injection', verified: false },
            ],
        },
    };
    const sb = require('./scoreboard');
    const model = sb.buildModel(exp, sb.loadBuilders(), 'test');
    const lines = model.strings.filter((s) => s.field === 'notice.ownerLine').map((s) => s.text);
    assert.equal(lines.length, 2);
    assert.match(lines[0], /How sure: proven/);
    assert.match(lines[1], /^Open question: at src\/b\.ts:9, can input run as code or as part of a query \(injection\)\?/);
    assert.ok(model.strings.some((s) => s.field === 'notice.owned.guidance' && /1 proven, 1 open question/.test(s.text)));
    const r = sb.scoreExport(exp, { sha: 'test' });
    assert.equal(r.summary.harmful, 0);
    assert.equal(r.summary.falseGreens, 0);
});

test('a cloud count from a cut read that does not say "at least" is a false green', () => {
    const s = (text, cut) => ({ field: 'cloud.count', rowKey: 'cloud:0:x', copy: 'rebuilt', text, cut });
    assert.deepEqual(greens({ strings: [s('77 resources', true)] }), ['cloud-count-omits-cut']);
    assert.deepEqual(greens({ strings: [s('at least 77 resources', true)] }), []);
    assert.deepEqual(greens({ strings: [s('77 resources', false)] }), []);
});

test('the cloud account check is scored as the screen groups and words it, from synthetic findings', () => {
    const hub = (title, resource, over = {}) => ({
        module: 'threats',
        severity: 'critical',
        title,
        resource,
        source: 'Security Hub',
        detail: 'Security Hub',
        kind: 'account',
        // The provider's text orders a removal: it is shown as theirs, not scored as Kodus advice.
        fix: { text: 'Remove the permissions from the policy.' },
        ...over,
    });
    const exp = {
        scan: { _id: { $oid: 'cloud-case' }, status: 'completed', applicationReport: { sources: [], accounts: [] } },
        fixJobs: [],
        cloudReports: [
            {
                report: {
                    checkedAt: '2026-01-01T00:00:00.000Z',
                    modules: { threats: 'read' },
                    threats: { source: 'Security Hub', pages: 10, capped: true },
                    findings: [
                        hub('Lambda function policies should prohibit public access', 'fn-a'),
                        hub('Lambda function policies should prohibit public access', 'fn-b'),
                        hub('Application load balancer should be configured to drop invalid http headers', 'alb-a', { severity: 'medium' }),
                        hub('CVE-2026-1 - zlib', 'img-a', { kind: 'vulnerability', package: 'zlib', fixedIn: '1.3.2', detail: 'Inspector' }),
                    ],
                },
            },
        ],
    };
    const r = scoreExport(exp, { sha: 'test' });
    assert.equal(r.summary.harmful, 0);
    assert.equal(r.summary.falseGreens, 0);
    const sb = require('./scoreboard');
    const model = sb.buildModel(exp, sb.loadBuilders(), 'test');
    const cloud = model.strings.filter((x) => x.field.startsWith('cloud.'));
    // Three groups, four strings each: meaning, step, reason, count.
    assert.equal(cloud.length, 12);
    assert.ok(cloud.some((x) => x.field === 'cloud.count' && x.text === 'at least 2 resources'));
    assert.ok(!cloud.some((x) => /Remove the permissions/.test(x.text)));
});
