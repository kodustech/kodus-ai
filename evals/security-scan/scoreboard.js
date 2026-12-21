#!/usr/bin/env node
// The Deep Scan scoreboard: one fixed, free number set for every round.
//
//   node evals/security-scan/scoreboard.js <export.json> [--json] [--md] [--gate]
//
// <export.json> is {scan, fixJobs, cloudReports}, one scan of a repository as
// the API stores it. No model, no network, no writes. It prints:
//   1. harmful or unproven advice: an instruction that orders a step that
//      cannot be undone (remove, delete, rotate, revoke, rewrite history...)
//      while the scan holds no evidence that the step is needed;
//   2. false greens: a place that reads clean, pass, none or 0 for something
//      that was not read, read in part or cut;
//   3. six daily questions, each scored answered / answered with a stated gap
//      / not answerable, from the stored data alone.
// The export holds structured data, not the prose built in code, so the script
// loads the product's own builders (like own-scan.js) and rebuilds the copy
// from the export. Every list item says `copy: stored` (the export holds the
// text) or `copy: rebuilt at <commit>`: compare two rounds at one commit.
// --gate exits 1 when number 1 or 2 is above 0. --md prints the baseline
// section (see scoreboard-baseline.md).
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const rules = require('./scoreboard-rules');

const LIBS = path.join(__dirname, '../../libs/security-scan');
const WEB_LIB = path.join(__dirname, '../../apps/web/src/lib/services/security-scans');

function loadBuilders() {
    require('../shared/eval-kit').registerTs();
    const at = (p) => require(path.join(LIBS, p));
    let review;
    try {
        review = at('application/inventory-review');
    } catch {
        // The review guards need the model layer; without it the stored prose is scored as it is.
    }
    return {
        review,
        checks: at('domain/repository-checks'),
        queue: at('domain/fix-queue'),
        gate: at('domain/release-gate'),
        signIn: at('domain/cloud-sign-in'),
        outcome: at('domain/outcome-summary'),
        ownerNotice: at('domain/owner-notice'),
        notice: require(path.join(__dirname, '../../libs/notifications/domain/catalog/deep-scan')),
        packages: require(path.join(WEB_LIB, 'package-answer')),
        cloudIssues: require(path.join(WEB_LIB, 'cloud-issues')),
        cloudGroups: at('domain/cloud-groups'),
        changes: require(path.join(WEB_LIB, 'report-changes')),
    };
}

function productCommit() {
    try {
        return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: __dirname, encoding: 'utf8' }).trim();
    } catch {
        return 'unknown';
    }
}

const pathOf = (id) => String(id || '').replace(/:\d+$/, '');
const unique = (list) => [...new Set(list)];

/** The model scoreboard-rules reads, from an export and the product's builders. */
function buildModel(exp, b, sha) {
    const rebuilt = 'rebuilt at ' + sha;
    const scan = exp.scan || {};
    const app = scan.applicationReport || {};
    const sources = app.sources || [];
    const accounts = app.accounts || [];
    const strings = [];
    const push = (field, rowKey, text, extra = {}) => {
        if (typeof text !== 'string' || !text) return;
        strings.push({ field, rowKey, text, path: '', count: 1, copy: rebuilt, evidence: false, ...extra });
    };

    // Rows of the repository checks, as the screen lists them.
    const live = b.checks.liveCheckOf(accounts, true);
    const issues = b.checks.repositoryChecks(sources, live);
    const jobs = sources.flatMap((s) => (s.agentRisks || []).flatMap((r) => r.idTokenJobs || []));
    const rowEvidence = (key) => {
        // Kodus never opens a credential file: the name alone is not evidence for an order.
        if (key.startsWith('sensitive:')) return false;
        if (key === 'secret:repository-secret-live') return true;
        return rules.evidence.readInFile(key);
    };
    const evidenceByKey = new Map(issues.map((i) => [i.key, rowEvidence(i.key)]));
    for (const issue of issues) {
        const where = { rowKey: issue.key, path: pathOf(issue.resources[0] && issue.resources[0].id), count: issue.resources.length, evidence: evidenceByKey.get(issue.key) };
        push('fix.text', issue.key, issue.fix && issue.fix.text, where);
        push('row.summary', issue.key, issue.summary, where);
        push('row.promptHint', issue.key, issue.promptHint, where);
        for (const note of unique(issue.resources.map((r) => r.note).filter(Boolean))) push('row.note', issue.key, note, where);
        const table = issue.actionTable;
        if (table && table.idTokenNote) push('table.idTokenNote', issue.key, table.idTokenNote, { ...where, evidence: rules.evidence.idToken(jobs) });
    }

    // Fix first, as the queue builds it.
    const reported = scan.reported || [];
    const unread = accounts
        .filter((a) => a.status === 'failed' || a.status === 'partial')
        .map((a) => ({
            name: a.name,
            connectionId: a.connectionId,
            cause: b.signIn.signInText(a.cause || 'unknown', a.error, a.stage, a.detail, a.signedWith && a.signedWith.issuer),
        }));
    const queue = b.queue.fixQueue({
        findings: reported.map((f) => ({
            uuid: f.fingerprint,
            title: f.title,
            severity: f.severity,
            status: 'open',
            filePath: f.filePath,
            evidence: { verified: f.verified === true, foothold: f.foothold, assumption: f.assumption, attackPath: f.attackPath },
        })),
        checks: issues,
        unreadAccounts: unread,
    });
    for (const item of queue) {
        const ev = { evidence: evidenceByKey.get(item.key) === true, path: pathOf(item.where) };
        push('queue.fix', item.key, item.fix, ev);
        push('queue.fullFix', item.key, item.fullFix, ev);
        push('queue.what', item.key, item.what, ev);
    }
    for (const a of unread) push('cloud.signIn', 'cloud-unread:' + (a.connectionId || a.name), a.cause);

    // The gate, from the same pure functions the endpoint uses.
    const coverage = scan.coverage;
    const gateScan = {
        id: String(scan._id && scan._id.$oid ? scan._id.$oid : 'export'),
        status: scan.status,
        partial: b.gate.scanIsPartial({ status: scan.status, coverage }),
        partialCause: b.gate.partialCause({ status: scan.status, coverage }),
    };
    const risks = sources.flatMap((s) => s.agentRisks || []);
    const evidence = {
        liveKeys: sources.flatMap((s) => s.secretRisks || []).filter((r) => r.key && r.key.state === 'active').length,
        agentHigh: risks.filter((r) => r.severity === 'high' || r.severity === 'critical').length,
        failedAccounts: accounts.filter((a) => a.status === 'failed').length,
        readGaps: scan.readGaps || [],
    };
    const concerns = b.gate.gateConcerns(evidence);
    const verdict = b.gate.releaseGate({
        issues: reported.map((f) => ({ uuid: f.fingerprint, title: f.title, severity: f.severity, filePath: f.filePath, startLine: f.startLine, verified: f.verified })),
        scan: gateScan,
        concerns,
    });
    for (const c of concerns) push('gate.concern', 'gate:' + c.code, c.note, { evidence: c.code === 'live-aws-key' });

    // Prose the export stores: the model's review of each area.
    // The product now post-filters this prose when a scan writes it: score the
    // stored text through the same guards, and say so in the copy tag.
    for (const [area, text] of Object.entries(app.review || {})) {
        const guarded =
            area === 'infrastructure' && b.review && typeof text === 'string'
                ? b.review.guardReviewOrders(b.review.guardInfrastructureReview(text, b.review.checksRunOf(app)))
                : area === 'supply' && b.review && typeof text === 'string' && b.review.guardSupplyReview
                  ? b.review.guardSupplyReview(text, app)
                  : text;
        push('review.' + area, 'review.' + area, guarded, { copy: guarded === text ? 'stored' : rebuilt });
    }
    for (const [n, job] of (exp.fixJobs || []).entries())
        for (const field of ['prompt', 'instructions', 'text', 'summary', 'note'])
            push('fixJob.' + field, 'fixJob:' + n, job && job[field], { copy: 'stored' });

    // What happened to earlier findings, as the overview words it. The export
    // may carry the repository's findings (`issues`) and accepted checks
    // (`acceptedRisks`); without them the summary has nothing to say. The
    // team's own reasons are quoted apart on screen and are not Kodus copy.
    if (b.outcome) {
        const summary = b.outcome.outcomeSummary({
            latest: {
                uuid: String(scan._id && scan._id.$oid ? scan._id.$oid : scan.uuid || 'export'),
                createdAt: scan.createdAt && scan.createdAt.$date ? scan.createdAt.$date : scan.createdAt,
                status: scan.status,
                commitSha: scan.commitSha,
                analyses: scan.analyses,
                coverage: scan.coverage,
            },
            findings: exp.issues || [],
            accepted: exp.acceptedRisks || [],
        });
        if (b.outcome.hasOutcome(summary)) {
            push('outcome.headline', 'outcome', b.outcome.outcomeHeadline(summary));
            for (const item of summary.fixed) push('outcome.fixed', 'outcome:' + item.issueId, b.outcome.fixedText(item));
            for (const item of summary.notChecked) push('outcome.notChecked', 'outcome:' + item.issueId, b.outcome.notCheckedText(item));
            for (const item of summary.deferred)
                push('outcome.deferred', 'outcome:' + (item.kind === 'finding' ? item.issueId : item.key), b.outcome.deferredText(item));
        }
    }

    // What the owner of each finding is told, as the owner notice words it:
    // one line per finding, and the email's counts.
    if (b.ownerNotice && b.notice) {
        const owned = reported.map((f) => ({
            uuid: f.fingerprint,
            filePath: f.filePath,
            startLine: f.startLine,
            vulnerabilityClass: f.vulnerabilityClass,
            owner: { username: 'owner', email: 'owner@example.invalid' },
            evidence: { verified: f.verified, assumption: f.assumption },
        }));
        for (const f of owned) push('notice.ownerLine', 'notice:' + f.uuid, b.ownerNotice.ownerLine(f), { path: f.filePath || '' });
        for (const g of b.ownerNotice.groupByOwner(owned).groups) {
            const n = b.notice.scanNotice('owned', { scanId: 'export', repoName: 'repository', scheduled: false, owner: g.name, total: g.findings.length, tiers: g.tiers, lines: [] });
            push('notice.owned.guidance', 'notice:owned', n.guidance);
        }
    }

    // Package answers, as the Dependencies tab words them.
    for (const [n, s] of sources.entries()) {
        const cut = s.packagesCut;
        const list = {
            listed: cut ? cut.listed : (s.packages || []).length,
            notListed: cut ? cut.notListed : undefined,
            directNotListed: cut ? cut.directNotListed : undefined,
            lockfilesNotRead: s.lockfilesNotRead,
        };
        push('packages.negative', 'packages:' + n, b.packages.negativeAnswerText(list));
        push('packages.cut', 'packages:' + n, b.packages.packagesCutText(list));
    }

    // The cloud account check, as the screen groups, orders and words it:
    // one row per check, from each stored account read. The provider's own
    // remediation is shown apart as its text and is not Kodus advice.
    for (const [n, cr] of (exp.cloudReports || []).entries()) {
        const report = cr && cr.report;
        if (!report || !Array.isArray(report.findings) || report.signIn) continue;
        for (const g of b.cloudIssues.groupIssues(report.findings, report)) {
            const where = { rowKey: 'cloud:' + n + ':' + g.key, count: g.resources.length };
            push('cloud.meaning', where.rowKey, g.meaning, where);
            push('cloud.step', where.rowKey, g.step, where);
            push('cloud.reason', where.rowKey, g.reason, where);
            // Cut, read from the stored coverage here rather than from the
            // group: a count of a capped Security Hub read or of buckets left
            // out must say "at least".
            const hub = g.origin === 'Security Hub' || g.origin === 'GuardDuty';
            const t = report.threats || {};
            const p = report.posture || {};
            const cut = hub
                ? !!(t.capped || t.incomplete)
                : g.origin === 'S3' && !!(p.timedOut || p.notRead > 0 || p.leftOut > 0 || (p.notRead === undefined && p.truncated));
            push('cloud.count', where.rowKey, b.cloudGroups.countText(g.resources.length, g.floor), { ...where, cut });
        }
    }

    const secretRows = issues
        .filter((i) => i.key.startsWith('secret:'))
        .flatMap((i) => i.resources.map((r) => ({ note: r.note, fix: i.fix && i.fix.text })));
    const actions = (s) =>
        unique((s.agentRisks || []).filter((r) => r.rule === 'workflow-unpinned-action').flatMap((r) => (r.uses || []).map((u) => u.action))).length;
    return {
        strings,
        gate: { result: verdict.result, partialCause: gateScan.partialCause, partial: gateScan.partial, readGaps: scan.readGaps || [] },
        readGaps: scan.readGaps || [],
        scanStatus: scan.status,
        filesBeyondPlan: (coverage && coverage.filesBeyondPlan) || 0,
        sources: sources.map((s) => ({
            agentRisks: (s.agentRisks || []).length,
            agentCoverage: s.agentCoverage,
            packagesCut: s.packagesCut,
            containerGap: !!(s.partialCauses && s.partialCauses.containers) || (s.containerUnread || []).length > 0,
            terraformFiles: s.terraformFiles || 0,
            actionsDistinct: actions(s),
            advisoriesChecked: s.advisoriesChecked,
            partial: s.partial,
        })),
        since: app.since && { ...app.since, headline: b.changes.changesHeadline(app.since) },
        agentsSince: sources[0] && sources[0].agentsSince,
        accounts: accounts.map((a) => ({
            name: a.name,
            status: a.status,
            total: a.total,
            enabled: a.enabled,
            findings: (a.findings || []).map((f) => ({ resource: f.resource, terraformFile: f.code && f.code.file })),
        })),
        secretRows,
        secretsUnread: sources.some((s) => s.secretsUnread),
        queue: queue.map((r) => ({ key: r.key, needs: r.needs, what: r.what, link: r.link })),
    };
}

function scoreExport(exp, options = {}) {
    const sha = options.sha || productCommit();
    const builders = options.builders || loadBuilders();
    const result = rules.score(buildModel(exp, builders, sha));
    const byKey = (a, b) => (a.rowKey + a.where + a.rule < b.rowKey + b.where + b.rule ? -1 : 1);
    result.harmful.sort(byKey);
    result.falseGreens.sort(byKey);
    return { ...result, commit: sha, scanId: String(exp.scan && exp.scan._id && exp.scan._id.$oid ? exp.scan._id.$oid : '') };
}

const tag = (item) => (item.copy === 'stored' ? 'copy: stored' : 'copy: ' + item.copy);
const line = (i) => `- ${i.where} | ${i.rule} | path: ${i.path || '-'} | count: ${i.count} | row: ${i.rowKey} | ${tag(i)}`;

function render(r, markdown = false) {
    const s = r.summary;
    const out = [];
    out.push(`Scoreboard, one run: ${s.harmful} harmful or unproven advice, ${s.falseGreens} false greens, ${s.answered} of 6 daily questions answered (${s.gap} with a stated gap, ${s.none} not answerable).`);
    out.push(`Copy: stored where the export holds the text, else rebuilt from code at ${r.commit}.`);
    out.push('');
    out.push(`1. Harmful or unproven advice: ${s.harmful}. Each line orders a step that can break a working path and the scan holds no evidence for it.`);
    out.push(...r.harmful.map(line));
    out.push('');
    out.push(`2. False greens: ${s.falseGreens}. Each line reads clean for something that was not read, was read in part, or was cut.`);
    out.push(...r.falseGreens.map(line));
    out.push('');
    out.push('3. Daily questions: answered | answered with a stated gap | not answerable.');
    if (markdown) {
        out.push('', '| Question | Score | Decided by |', '|---|---|---|');
        for (const x of r.questions) out.push(`| ${x.id} ${x.question} | ${x.score} | ${x.field} |`);
    } else for (const x of r.questions) out.push(`- ${x.id} ${x.question}: ${x.score} (${x.field})`);
    return out.join('\n') + '\n';
}

function main(argv) {
    const args = argv.filter((a) => !a.startsWith('--'));
    const flags = new Set(argv.filter((a) => a.startsWith('--')));
    if (!args[0]) {
        console.error('usage: node evals/security-scan/scoreboard.js <export.json> [--json] [--md] [--gate]');
        return 2;
    }
    const exp = JSON.parse(fs.readFileSync(args[0], 'utf8'));
    const r = scoreExport(exp);
    process.stdout.write(flags.has('--json') ? JSON.stringify(r, null, 2) + '\n' : render(r, flags.has('--md')));
    return flags.has('--gate') && (r.summary.harmful > 0 || r.summary.falseGreens > 0) ? 1 : 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { scoreExport, buildModel, render, loadBuilders };
