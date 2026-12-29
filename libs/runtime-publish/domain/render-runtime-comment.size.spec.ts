import { RuntimeRunReportSchema, type RuntimeRunReport } from '@libs/runtime/run';

import { renderCheckOutput, renderReportComment, runtimeLinks, type WorkspaceRefLine } from './render-runtime-comment';

// A report comment fits the smallest body a supported forge accepts, whatever a schema-valid report holds: the largest
// sections are shortened and say so, and the verdict and every finding stay. Synthetic values only.

/** The smallest comment body among the supported forges, in characters; the publisher's marker goes after the body. */
const SMALLEST_FORGE_BODY = 32_768;
const MARKER_ROOM = 256;

const links = runtimeLinks('https://app.kodus.test/', { runId: '0b9f4c1e-8d2a-4f6b-9a3c-1e2d3f4a5b6c', repositoryId: 'repo-1' });
const SHA = 'a1b2c3d'.padEnd(40, '0');
const w = (n: number, c = 'x') => c.repeat(n);
const route = (i: number) => `POST /orders/${i}/items`;

/** A finding at the size the report schema admits: four replay requests of a 1,024 character path and a 500 character body. */
const finding = (i: number) => ({
    entryPoint: route(i),
    probeId: `p-${i}`,
    verdict: 'finding',
    findingKind: 'behavior_change',
    intent: 'unintended',
    base: { status: 200 },
    pr: { status: 500 },
    scenario: w(160, 'word ').slice(0, 160),
    via: `src/${w(100, 'b')}.ts`,
    differingFields: [w(128, 'f'), w(128, 'g'), w(128, 'h'), w(128, 'i'), w(128, 'j')],
    replay: { requests: [0, 1, 2, 3].map((k) => ({ method: 'POST', path: `/${w(1000, 'p')}${k}`, body: w(500, 'q') })) },
    leafChanges: { undescribed: [0, 1, 2, 3, 4].map((k) => ({ path: `${w(250, 'k')}${k}`, kind: 'changed', base: w(200, 'm'), pr: w(200, 'n') })), undescribedCount: 5, describedCount: 0, mentions: [] },
});

function reportOf(findings: number, uncovered = 0): RuntimeRunReport {
    const parsed = RuntimeRunReportSchema.safeParse({
        state: 'regression',
        verdictState: 'regression',
        headSha: SHA,
        requestedAt: '2026-10-31T14:00:00.000Z',
        paths: Array.from({ length: findings }, (_, i) => finding(i)),
        uncovered: Array.from({ length: uncovered }, (_, i) => ({ entryPoint: `GET /${w(100, 'u')}/${i}`, reason: 'no_probe' })),
        blockedOutbound: [],
    });
    expect(parsed.error?.message).toBeUndefined();
    return parsed.data!;
}

/** Every block the comment opens, it closes: a cut never leaves a fence or a collapsed block open. */
function expectWellFormed(body: string) {
    const lines = body.split('\n');
    expect(lines.filter((l) => l.startsWith('````')).length % 2).toBe(0);
    expect(lines.filter((l) => l.startsWith('<details>')).length).toBe(lines.filter((l) => l === '</details>').length);
}

const findingsOf = (body: string) => body.slice(body.indexOf('**Findings**'), body.indexOf('Prompt to fix with AI'));

describe('the size of a report comment', () => {
    it.each([true, false])('keeps seven findings with full-size replay requests within the smallest forge body, whole in the list (collapsible %s)', (collapsible) => {
        const body = renderReportComment(reportOf(7), links, { collapsible });
        expect(body.length).toBeLessThanOrEqual(SMALLEST_FORGE_BODY - MARKER_ROOM);
        expect(Buffer.byteLength(body)).toBeLessThanOrEqual(SMALLEST_FORGE_BODY - MARKER_ROOM);
        expect(body.split('\n')[0]).toMatch(/^### 🔴 Kody Proof · /);
        // Each finding keeps its full line: the route, both answers and the fields that differ.
        const list = findingsOf(body);
        for (let i = 0; i < 7; i++) expect(list).toContain(`\`${route(i)}\``);
        expect(list.match(/- ❌ \*\*Regression/g)).toHaveLength(7);
        expect(list.match(/main answered 200 OK, this PR 500 Internal Server Error/g)).toHaveLength(7);
        // What gave way is the prompt's replay requests, and the comment says it was shortened.
        expect(body).toContain('Prompt to fix with AI');
        expect(body).toContain('(Truncated: the requests to replay are on the Run page.)');
        expect(body).toContain('_This comment was shortened to fit the pull request. The whole report is on the [Run page](');
        expect(body).toContain(`Commit \`${SHA.slice(0, 7)}\``);
        expectWellFormed(body);
    });

    it.each([true, false])('lists every finding of the largest report the schema admits, each at least by its route (collapsible %s)', (collapsible) => {
        const body = renderReportComment(reportOf(100, 100), links, { collapsible });
        expect(body.length).toBeLessThanOrEqual(SMALLEST_FORGE_BODY - MARKER_ROOM);
        expect(Buffer.byteLength(body)).toBeLessThanOrEqual(SMALLEST_FORGE_BODY - MARKER_ROOM);
        expect(body.split('\n')[0]).toMatch(/^### 🔴 Kody Proof · /);
        const list = findingsOf(body);
        for (let i = 0; i < 100; i++) expect(list).toContain(`\`${route(i)}\``);
        expect(list.match(/- ❌ \*\*Regression/g)).toHaveLength(100);
        // The sections that were cut say how much is left out, and where it is.
        expect(body).toMatch(/_Truncated: \d+ more on the \[Run page\]\(/);
        expect(body).toContain('_This comment was shortened to fit the pull request.');
        expect(body).toContain(`Commit \`${SHA.slice(0, 7)}\``);
        expectWellFormed(body);
    });

    it('leaves a report that fits as it is, with no note', () => {
        const body = renderReportComment(reportOf(2), links, { collapsible: true });
        expect(body).not.toContain('shortened');
        expect(body).not.toContain('Truncated');
        // Both findings' replay requests are whole in the prompt.
        expect(body.match(/Replay these requests on both branches/g)).toHaveLength(2);
        expect(body).toContain(`"POST /${w(1000, 'p')}3" with body "${w(500, 'q')}"`);
    });

    it.each([true, false])('stays within the smallest forge body when every value of the prompt is made of characters a JSON string escapes (collapsible %s)', (collapsible) => {
        const report = reportOf(10);
        for (const p of report.paths) {
            p.scenario = w(160, '"');
            p.entryPoint = `POST /${w(500, '\\')}`;
            p.via = w(512, '"');
            for (const r of p.replay!.requests) Object.assign(r, { path: w(1_024, '"'), body: w(500, '\\') });
            for (const l of p.leafChanges!.undescribed) Object.assign(l, { path: w(256, '"'), base: w(200, '\\'), pr: w(200, '"') });
        }
        expect(RuntimeRunReportSchema.safeParse(report).error?.message).toBeUndefined();
        const body = renderReportComment(report, links, { collapsible });
        expect(body.length).toBeLessThanOrEqual(SMALLEST_FORGE_BODY - MARKER_ROOM);
        expect(Buffer.byteLength(body)).toBeLessThanOrEqual(SMALLEST_FORGE_BODY - MARKER_ROOM);
        expect(body.split('\n')[0]).toMatch(/^### 🔴 Kody Proof · /);
        expect(findingsOf(body).match(/- ❌ \*\*Regression/g)).toHaveLength(10);
        expect(body).toContain('_This comment was shortened to fit the pull request.');
        expectWellFormed(body);
        // What is left of the prompt still reads as whole JSON strings between the product's sentences.
        const prompt = body.slice(body.indexOf('````text\n') + 9, body.indexOf('\n````\n', body.indexOf('````text')));
        for (const quoted of prompt.match(/"(?:[^"\\]|\\.)*"/g) ?? []) expect(() => JSON.parse(quoted)).not.toThrow();
        expect(prompt.replace(/"(?:[^"\\]|\\.)*"/g, '')).not.toMatch(/["\\]/);
    });
});

// The check of a Run carries counts and a few bounded lists, each value cut as a code span: its summary stays a small fraction
// of what a forge takes for a check, whatever the report. No part of it is shortened, so this only holds the lists to that.
describe('the size of the check of a Run', () => {
    /** Far under the summary a check run takes (the suite's check is bound to 20,000 characters, render-suite-check.ts). */
    const CHECK_SUMMARY_ROOM = 10_000;
    const workspace: WorkspaceRefLine[] = Array.from({ length: 10 }, (_, i) => ({ alias: `${w(62, 'r')}${i}`, baseSha: SHA, headSha: SHA, source: 'default_branch', branch: `feat/*${w(300, 'b')}${i}` }));
    const widest = (over: Record<string, unknown>): RuntimeRunReport => {
        const parsed = RuntimeRunReportSchema.safeParse({
            state: 'partly_tested',
            verdictState: 'partly_tested',
            headSha: SHA,
            requestedAt: '2026-10-31T14:00:00.000Z',
            paths: Array.from({ length: 100 }, (_, i) => finding(i)),
            uncovered: Array.from({ length: 100 }, (_, i) => ({ entryPoint: `GET /${w(100, 'u')}/${i}`, reason: 'no_probe' })),
            blockedOutbound: [],
            recipeChangedInPr: Array.from({ length: 20 }, (_, i) => `.kodus/${w(190, 'c')}${i}.yml`),
            recipeChangedInMember: w(63, 'm'),
            prEgressDenied: { hosts: Array.from({ length: 5 }, (_, i) => `${w(60, 'h')}.${w(60, 'o')}.${w(60, 's')}.${w(60, 't')}${i}.test`) },
            coldBuild: { side: 'pr', cause: 'build_state_evicted', evictedAt: '2026-10-31T13:00:00.000Z' },
            ...over,
        });
        expect(parsed.error?.message).toBeUndefined();
        return parsed.data!;
    };

    it.each([
        ['partly tested, waiting for a person', {}],
        ['a regression', { state: 'regression', verdictState: 'regression' }],
        ['no regression', { state: 'no_regressions', verdictState: 'no_regressions', prEgressDenied: undefined }],
        ['nothing to test', { state: 'nothing_to_test', verdictState: 'nothing_to_test', paths: [], uncovered: [], prEgressDenied: undefined, noRuntimeEffect: Array.from({ length: 20 }, (_, i) => `src/${w(500, 'n')}${i}.ts`) }],
    ])('keeps the summary of the widest report small: %s', (_name, over) => {
        const out = renderCheckOutput(widest(over), links, { workspace });
        expect(out.summary.length).toBeLessThan(CHECK_SUMMARY_ROOM);
        expect(out.summary).not.toContain('\n');
    });
});
