import type { ReportPath, RuntimeRunReport } from '@libs/runtime/run';

import { browserEvidenceProbeIds, browserEvidenceTable, MAX_BROWSER_EVIDENCE_TABLES, renderReportComment, runtimeLinks, type RuntimeLinks } from './render-runtime-comment';

const RUN = '0b9f4c1e-8d2a-4f6b-9a3c-1e2d3f4a5b6c';
const BASE_URL = 'https://api.kodus.test/runtime/public/evidence/' + 'a'.repeat(43);
const PR_URL = 'https://api.kodus.test/runtime/public/evidence/' + 'b'.repeat(43);

// A PR that controls the page text and the probe's step target tries to break out of the attribute and the table.
const HOSTILE = '"><script>alert(1)</script> | ![x](https://evil.test/x.png) @here';

const browserRegression: ReportPath = {
    entryPoint: 'GET /',
    via: 'public/app.js',
    probeId: 'orders-page',
    verdict: 'finding',
    findingKind: 'behavior_change',
    intent: 'unintended',
    base: { browser: { passed: 4, total: 4 } },
    pr: { browser: { passed: 3, total: 4 } },
    differingFields: ['steps', 'step.3.value'],
    browserStep: { index: 3, kind: 'expectText', target: '#orders', outcome: 'fails_on_pr' },
    pixelDiffPercent: 1.3,
};
const visualChange: ReportPath = {
    entryPoint: 'GET /orders',
    probeId: 'orders-screen',
    base: { browser: { passed: 4, total: 4 } },
    pr: { browser: { passed: 4, total: 4 } },
    verdict: 'inconclusive',
    differingFields: ['pixels.2'],
    pixelDiffPercent: 3,
};
const httpRegression: ReportPath = {
    entryPoint: 'POST /orders',
    probeId: 'empty-cart',
    verdict: 'finding',
    findingKind: 'behavior_change',
    intent: 'unintended',
    base: { status: 400 },
    pr: { status: 500 },
};

function report(paths: ReportPath[]): RuntimeRunReport {
    return {
        state: 'regression',
        verdictState: 'regression',
        headSha: 'a1b2c3d'.padEnd(40, '0'),
        requestedAt: '2026-10-31T14:00:00.000Z',
        trigger: 'pull_request',
        bootMs: 108_000,
        paths,
        uncovered: [],
        blockedOutbound: [],
        commands: 14,
        machinesDestroyed: true,
        cellOwner: 'kodus',
    };
}

const linksWith = (images: RuntimeLinks['images']): RuntimeLinks => ({ ...runtimeLinks('https://app.kodus.test/', { runId: RUN, repositoryId: 'repo-1' }), images });

describe('browserEvidenceTable: screenshots of main and of this PR side by side', () => {
    it('renders one table row with both images, indented under the finding', () => {
        expect(browserEvidenceTable(browserRegression, linksWith({ 'orders-page': { base: BASE_URL, pr: PR_URL } }))).toEqual([
            '',
            '  | main | this PR |',
            '  |---|---|',
            `  | <img src="${BASE_URL}" width="400" alt="Screenshot on main"> | <img src="${PR_URL}" width="400" alt="Screenshot on this PR"> |`,
        ]);
    });

    it('says which side has no screenshot', () => {
        const lines = browserEvidenceTable(browserRegression, linksWith({ 'orders-page': { pr: PR_URL } }));
        expect(lines[3]).toBe(`  | No screenshot | <img src="${PR_URL}" width="400" alt="Screenshot on this PR"> |`);
    });

    it('renders nothing for a path that is not a browser probe, even with images under its id', () => {
        expect(browserEvidenceTable(httpRegression, linksWith({ 'empty-cart': { base: BASE_URL, pr: PR_URL } }))).toEqual([]);
    });

    it('renders nothing without images for the probe', () => {
        expect(browserEvidenceTable(browserRegression, linksWith(undefined))).toEqual([]);
        expect(browserEvidenceTable(browserRegression, linksWith({ other: { base: BASE_URL } }))).toEqual([]);
    });

    it('puts no PR-controlled text in the table: fixed alt text, only the URLs the product minted', () => {
        const hostile: ReportPath = { ...browserRegression, entryPoint: HOSTILE, via: HOSTILE, browserStep: { index: 3, kind: 'expectText', target: HOSTILE.slice(0, 120), outcome: 'fails_on_pr' } };
        const lines = browserEvidenceTable(hostile, linksWith({ 'orders-page': { base: BASE_URL, pr: PR_URL } })).join('\n');
        expect(lines).not.toContain('script');
        expect(lines).not.toContain('evil.test');
        expect(lines).not.toContain('@here');
    });

    it('drops a URL that could close the attribute or the tag', () => {
        const lines = browserEvidenceTable(browserRegression, linksWith({ 'orders-page': { base: 'https://x.test/a" onerror="x', pr: 'javascript:alert(1)' } }));
        expect(lines).toEqual([]);
    });
});

describe('renderReportComment with images', () => {
    it('shows the table right under a browser regression and a visual change, never under an HTTP finding', () => {
        const body = renderReportComment(
            report([browserRegression, visualChange, httpRegression]),
            linksWith({
                'orders-page': { base: BASE_URL, pr: PR_URL },
                'orders-screen': { base: BASE_URL, pr: PR_URL },
                'empty-cart': { base: BASE_URL, pr: PR_URL },
            }),
        );
        const lines = body.split('\n');
        const regression = lines.findIndex((l) => l.startsWith('- ❌ **Regression** `GET /`'));
        expect(lines.slice(regression + 1, regression + 4)).toEqual(['', '  | main | this PR |', '  |---|---|']);
        const visual = lines.findIndex((l) => l.startsWith('- 🟡 **Visual change**'));
        expect(lines[visual + 2]).toBe('  | main | this PR |');
        const http = lines.findIndex((l) => l.startsWith('- ❌ **Regression** `POST /orders`'));
        expect(lines[http + 2]).not.toBe('  | main | this PR |');
        expect(body.match(/<img /g)).toHaveLength(4);
    });

    it('is the same comment as before without images', () => {
        const without = renderReportComment(report([browserRegression, visualChange]), runtimeLinks('https://app.kodus.test/', { runId: RUN, repositoryId: 'repo-1' }));
        expect(without).not.toContain('<img');
        expect(renderReportComment(report([browserRegression, visualChange]), linksWith({}))).toBe(without);
    });
});

describe('browserEvidenceProbeIds: the probes whose screenshots the comment shows', () => {
    it('lists browser regressions and visual changes only', () => {
        expect(browserEvidenceProbeIds(report([httpRegression, browserRegression, visualChange]))).toEqual(['orders-page', 'orders-screen']);
    });

    it('lists nothing for a report without browser findings', () => {
        expect(browserEvidenceProbeIds(report([httpRegression]))).toEqual([]);
    });

    it('is bounded', () => {
        const many = Array.from({ length: 9 }, (_, i) => ({ ...browserRegression, probeId: `p${i}` }));
        expect(browserEvidenceProbeIds(report(many))).toHaveLength(MAX_BROWSER_EVIDENCE_TABLES);
    });
});
