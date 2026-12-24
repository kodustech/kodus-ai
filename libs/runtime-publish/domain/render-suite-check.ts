import { type FullReason, NOT_RUN_CAUSE_PHRASE, INFRA_SPECS_SHOWN, type SuiteCheckConclusion, type SuiteReport, type SuiteUnavailableReason, suiteConclusionOf } from '@libs/runtime/suite';

import { type CommentPart, fitComment, fixedPart } from './fit-comment';
import type { PublishEnvironment } from './publish-environment';
import { codeExcerpt, type RuntimeLinks } from './render-runtime-comment';

// The suite's own check (docs/runtime/e2e-suites.md section 10.1): `Kody Proof e2e`, beside the Run's `Kody Proof`. Every
// sentence is the product's, written from the structured report; nothing of the Runtime's own text reaches the PR except the
// bounded error of an annotation.

export const KODY_RUNTIME_E2E_CHECK_NAME = 'Kody Proof e2e';

/** One check per environment the PR runs in, named with it, as the Run's check is. */
export const suiteCheckNameOf = (env: PublishEnvironment): string => (env.key && env.name ? `${KODY_RUNTIME_E2E_CHECK_NAME} (${env.name})` : KODY_RUNTIME_E2E_CHECK_NAME);

const FULL_REASON_TEXT: Record<FullReason, string> = {
    manifest: 'a dependency manifest changed',
    lockfile: 'a lockfile changed',
    config: 'a runner, build or compose configuration changed',
    shared_routing: 'shared routing or setup code changed',
    uncovered_file: 'a changed file is covered by no spec, so nothing is skipped on a guess',
    map_missing: 'no coverage map is stored for this environment yet',
    changes_unknown: 'the files this pull request changes could not be read',
    map_stale: 'the stored coverage map is too old to trust',
    map_digest: 'the suite changed since the coverage map was made',
    noise_file: 'a changed file is exercised by most specs',
    ready_for_review: 'the pull request is ready for review',
    baseline: 'this is the baseline on main',
    shadow: 'this is a shadow run, the whole suite selection is compared with',
    selection_miss: 'a recent selection missed a failing spec, so this environment runs the whole suite for now',
    selection_off: 'selection is off for this environment after repeated misses, until a person turns it back on',
    huge_diff: 'the change is too wide to narrow the specs',
    no_main_pass: 'no spec has a recorded pass on main yet, so none is proven safe to skip',
};

const UNAVAILABLE_TEXT: Record<SuiteUnavailableReason, string> = {
    template_missing: 'There is no ready environment template yet, so the suite cannot be listed or run. A build is requested; push again once it is ready.',
    no_host: 'No host could be started for the suite. Push again, or run it again from the Run page.',
    list_failed: 'The spec files of the suite could not be listed.',
    no_repository: 'The repository of this suite run is not known to the Runtime.',
    no_specs: 'The recipe names no spec file this run can execute.',
};

/**
 * What the author does after an infrastructure failure. One constant, so the check and the docs say the same thing. Kody has
 * no re-run command of its own, so it names GitHub's native check Re-run (the Checks tab of the pull request).
 */
export const SUITE_INFRA_RERUN_INSTRUCTION = "Re-run this check with GitHub's Re-run button on the check once the infrastructure error is gone.";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const minutes = (ms: number) => `${Math.max(1, Math.round(ms / 60_000))} min`;

/** GitHub's limit on a commit status description, which is the title when the connection has no Checks API. */
export const SUITE_TITLE_MAX = 140;

/**
 * The bound of the check's summary, in characters. GitHub takes a check run's summary up to 65,535; this stays under it even
 * where every character takes three bytes. A summary over it gives up what is largest first: the newly failing tests it lists,
 * from the last one back, with a line that counts the rest; the areas of the PR selection after the first ones.
 */
export const SUITE_CHECK_SUMMARY_MAX_CHARS = 20_000;
/** The areas the selection line names when the summary is over its bound; the rest are counted. */
export const SUITE_SUMMARY_AREAS_SHORT = 20;

// An area name and the always rule come from the repository (its area map, its recipe): one plain token each, nothing that renders.
const plainToken = (v: string) => v.replace(/[^\w.:/@-]/g, '').slice(0, 64) || '?';

/** `always @tier critical + areas a, b` for the first `shown` areas, `+N more` for the rest; `code` wraps each value as a code span. */
function prSelectionWords(s: SuiteReport['selection'], shown: number, code: boolean): string {
    const wrap = (v: string) => (code ? `\`${v}\`` : v);
    const areas = (s.areas ?? []).map(plainToken);
    const listed = areas.slice(0, shown).map(wrap).join(', ');
    const more = areas.length > shown ? `${listed ? ' ' : ''}+${areas.length - shown} more` : '';
    const always = s.always ? `always ${wrap(s.always.split(/\s+/).map(plainToken).join(' '))}` : undefined;
    const parts = [...(always ? [always] : []), ...(areas.length ? [`areas ${listed}${more}`] : [])];
    return `PR selection: ${parts.join(' + ')}`;
}

/** The title with how many specs the PR selection ran and why, within the status description's 140 characters (areas cut first). */
function withPrSelection(title: string, r: SuiteReport): string {
    const s = r.selection;
    if (s.by !== 'pr_selection') return title;
    const count = `${title} · ${s.selected ?? 0} of ${s.total} specs`;
    for (let shown = s.areas?.length ?? 0; shown >= 0; shown--) {
        const full = `${count} (${prSelectionWords(s, shown, false)})`;
        if (full.length <= SUITE_TITLE_MAX) return full;
    }
    const short = `${count} (PR selection)`;
    return short.length <= SUITE_TITLE_MAX ? short : title;
}

function selectionLine(r: SuiteReport, areasShown = r.selection.areas?.length ?? 0): string {
    const s = r.selection;
    if (s.by === 'pr_selection') return `Ran ${s.selected ?? 0} of ${s.total} specs by the recipe's ${prSelectionWords(s, areasShown, true)}.`;
    if (s.mode === 'selected') return `Ran ${s.selected ?? 0} of ${s.total} specs the change can reach.`;
    if (s.mode === 'none') return 'No spec is reached by this change: none ran.';
    return s.reason ? `Ran the whole suite: ${FULL_REASON_TEXT[s.reason]}.` : 'Ran the whole suite.';
}

/** Why specs did not run, in plain words: how many ran, what stopped the rest, the wait for a host. Not a test finding. */
function diagnosisLines(r: SuiteReport): string[] {
    const d = r.diagnosis;
    if (!d) return [];
    const out: string[] = [];
    if (d.noHost) out.push(`No host came: ${d.noHost.detail}. No spec ran, so nothing here says anything about the code. Re-run the check, or add hosts if this repeats.`);
    else if (d.specsRan < d.specsTotal) out.push(`${d.specsRan} of ${d.specsTotal} specs ran.`);
    if (d.shardCapMs !== undefined) out.push(`The shard hit its ${minutes(d.shardCapMs)} cap (raise \`suite.timeoutSeconds.shard\` or add hosts); the specs it did not reach are not failures.`);
    if (d.hostWaitMs >= 60_000) out.push(`Waited ${minutes(d.hostWaitMs)} for a host.`);
    if (out.length > 0 && r.selection.mode === 'full' && r.selection.reason) out.push(`Selection: the whole suite, because ${FULL_REASON_TEXT[r.selection.reason]}.`);
    return out;
}

function titleOf(r: SuiteReport): string {
    if (r.state === 'running' || r.state === 'requested') return 'Running';
    if (r.unavailable) return 'Could not run';
    if (r.state === 'timed_out') return 'Timed out';
    if (r.state === 'cancelled') return 'Cancelled';
    if (r.state === 'errored') return 'Could not finish';
    const c = r.classes;
    const infra = r.infraFailures?.count ?? 0;
    if (r.state === 'passed' && r.quarantineDecisions?.some(d => d.suppressedTitles.length)) return 'Passed with quarantined failures';
    if (c.regression > 0) return `${plural(c.regression, 'regression')} · ${plural(r.totals.passed, 'spec')} passed`;
    if (r.diagnosis?.noHost) return 'No host came: no spec ran';
    if (infra > 0 && r.state === 'failed') return `Failed: ${plural(infra, 'infrastructure error')}`;
    const notRun = r.notRun;
    const notRunTitle = notRun ? `${plural(notRun.count, 'spec')} did not run${notRun.cause ? ` (${NOT_RUN_CAUSE_PHRASE[notRun.cause]})` : ''}` : undefined;
    if (r.state === 'neutral' && r.neutralReason === 'lenient_gate') {
        if (c.unclassified > 0) return `Not verified: ${plural(c.unclassified, 'failure')} not classified${notRun ? ` · ${plural(notRun.count, 'spec')} did not run` : ''}`;
        return notRunTitle ?? 'Not verified: not everything could be run';
    }
    if (c.unclassified > 0) return `${plural(c.unclassified, 'failure')} not classified`;
    if (r.state === 'failed' && r.totals.passed + r.totals.failed + r.totals.skipped === 0) return 'Failed: no spec ran';
    if (r.state === 'failed') return `${plural(r.totals.failed, 'spec')} failed`;
    if (r.state === 'neutral') return 'Not everything could be run';
    return `No regressions · ${plural(r.totals.passed, 'spec')} passed`;
}

export interface SuiteCheckOutput {
    title: string;
    summary: string;
    /** Absent while the suite runs. */
    conclusion?: SuiteCheckConclusion;
}

export function renderSuiteCheckOutput(r: SuiteReport, links: RuntimeLinks): SuiteCheckOutput {
    const open = r.state === 'running' || r.state === 'requested';
    const parts: CommentPart[] = [];
    let lines: string[] = [];
    if (open) {
        lines.push('Kody is running the end-to-end suite of this repository.');
    } else if (r.unavailable) {
        lines.push(UNAVAILABLE_TEXT[r.unavailable]);
    } else {
        lines.push('| | Specs |', '|---|---|', `| Passed | ${r.totals.passed} |`, `| Failed | ${r.totals.failed} |`, `| Skipped | ${r.totals.skipped} |`);
        if (r.totals.notRun > 0) lines.push(`| Not run | ${r.totals.notRun} |`);
        const c = r.classes;
        const classRows: Array<[string, number]> = [['Regression', c.regression], ['Pre-existing', c.preExisting], ['Flaky', c.flaky], ['Unclassified', c.unclassified], ['Infrastructure', c.infra]];
        if (classRows.some(([, n]) => n > 0)) {
            lines.push('', '| Failed test | Count |', '|---|---|', ...classRows.filter(([, n]) => n > 0).map(([k, n]) => `| ${k} | ${n} |`));
            if (c.preExisting > 0 || c.flaky > 0) lines.push('', 'Pre-existing and flaky failures do not fail this check.');
        }
    }
    if (r.quarantineDecisions?.length && !open) {
        const executed = r.quarantineDecisions.filter((d) => d.executed).length;
        const suppressed = r.quarantineDecisions.reduce((n, d) => n + d.suppressedTitles.length, 0);
        lines.push('', `Quarantined specs executed: ${executed}. Suppressed failures: ${suppressed}. Effective check: ${suiteConclusionOf(r.state, r.neutralReason)}.`);
        // The lines the summary can list at all: once they pass its bound alone, the rest are only counted.
        const listed: string[] = [];
        let beyond = 0;
        let size = 0;
        for (const d of r.quarantineDecisions) {
            for (const title of d.newTitles) {
                if (size > SUITE_CHECK_SUMMARY_MAX_CHARS) {
                    beyond++;
                    continue;
                }
                const line = `- Other failures in ${codeExcerpt(d.spec)}: ${codeExcerpt(title)}`;
                listed.push(line);
                size += line.length + 1;
            }
        }
        parts.push({ head: lines, items: listed.map((line) => ({ full: [line] })), more: (left) => [`- ${plural(left + beyond, 'more other failure is', 'more other failures are')} not listed here.`], essential: true });
        lines = [];
    }
    if (r.infraFailures && !open) {
        const f = r.infraFailures;
        lines.push('', `${plural(f.count, 'test')} failed on infrastructure, not on the code under test. This fails the check whatever the gate.`);
        // Spec paths and the error line come from the PR's own code: the same sanitizing as the comment.
        lines.push(...f.specs.slice(0, INFRA_SPECS_SHOWN).map((s) => `- ${codeExcerpt(s)}`));
        if (f.errorSignature) lines.push('', `Error: ${codeExcerpt(f.errorSignature)}`);
        lines.push('', SUITE_INFRA_RERUN_INSTRUCTION);
    }
    if (r.state === 'failed' && !open && !r.infraFailures && r.classes.regression === 0 && r.totals.passed + r.totals.failed + r.totals.skipped === 0) lines.push('', 'No spec reported a result, so there is nothing to say the change is safe. Re-run this check once the infrastructure is available.');
    if (r.state === 'neutral' && r.neutralReason === 'lenient_gate') lines.push('', 'Not verified: these failures are not proven to come from this pull request, and the gate is lenient, so the check does not fail.');
    if (r.notRun && !open) lines.push('', `${plural(r.notRun.count, 'spec')} did not run${r.notRun.cause ? `: ${NOT_RUN_CAUSE_PHRASE[r.notRun.cause]}` : ''}.`);
    if (!open) {
        const why = diagnosisLines(r);
        if (why.length > 0) lines.push('', ...why);
    }
    lines.push('');
    // The selection line names every area while the summary fits; over the bound it names the first ones, and it never leaves.
    const selectionShort = [selectionLine(r, Math.min(r.selection.areas?.length ?? 0, SUITE_SUMMARY_AREAS_SHORT))];
    parts.push({ head: lines, items: [{ full: [selectionLine(r)], short: selectionShort }], more: () => selectionShort, essential: true });
    lines = [];
    // The suite ran from the setup file Kody wrote, which the repository does not have yet: said, with where to review it.
    if (r.source === 'environment') lines.push(`Suite settings: the setup file Kody wrote from your CI, not in your repository yet.${links.settings ? ` [Review it and add it](${links.settings})` : ''}`);
    if (r.baseline) lines.push(`Baseline: \`${r.baseline.sha.slice(0, 7)}\` on main.`);
    if (r.baseDrift) lines.push(`main has moved ${plural(r.baseDrift, 'commit')} since this branch started: update the branch to confirm.`);
    if (r.baseDrift && r.selection.reachUnknown) lines.push(`Which specs this change reaches is not known (${FULL_REASON_TEXT[r.selection.reachUnknown]}), so a failing spec cannot be confirmed as a regression until the branch is up to date.`);
    if (r.durationMs !== undefined && !open) lines.push(`Time to result: ${minutes(r.durationMs)}.`);
    if (r.annotationsOmitted > 0) lines.push(`${r.annotationsOmitted} more failures are not annotated.`);
    // The link is the last part: a shortened summary says so right before it.
    parts.push(fixedPart(lines, true), fixedPart(links.run ? ['', `[Open the Run](${links.run})`] : [], true));
    const summary = fitComment(parts, SUITE_CHECK_SUMMARY_MAX_CHARS, ['', 'This summary was shortened to fit the check.']);
    return { title: withPrSelection(titleOf(r), r), summary, ...(open ? {} : { conclusion: suiteConclusionOf(r.state, r.neutralReason) }) };
}
