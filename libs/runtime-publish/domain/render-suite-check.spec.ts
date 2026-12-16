import { FULL_REASONS, type SuiteReport } from '@libs/runtime/suite';

import { KODY_RUNTIME_E2E_CHECK_NAME, renderSuiteCheckOutput, SUITE_INFRA_RERUN_INSTRUCTION, suiteCheckNameOf } from './render-suite-check';

const base: SuiteReport = {
    state: 'passed',
    mode: 'ci',
    mainSha: 'a'.repeat(40),
    prSha: 'b'.repeat(40),
    selection: { mode: 'full', reason: 'map_missing', total: 12 },
    totals: { passed: 12, failed: 0, skipped: 0, notRun: 0 },
    classes: { regression: 0, preExisting: 0, flaky: 0, unclassified: 0, infra: 0 },
    durationMs: 11 * 60_000,
    annotations: [],
    annotationsOmitted: 0,
    requestedAt: '2026-11-23T12:00:00.000Z',
};
const report = (over: Partial<SuiteReport> = {}): SuiteReport => ({ ...base, ...over });

describe('the name of the suite check', () => {
    it('is its own, beside the Run check: one per environment the PR runs in', () => {
        expect(KODY_RUNTIME_E2E_CHECK_NAME).toBe('Kody Proof e2e');
        expect(suiteCheckNameOf({ key: '' })).toBe('Kody Proof e2e');
        expect(suiteCheckNameOf({ key: 'abc', name: 'demo-shop' })).toBe('Kody Proof e2e (demo-shop)');
    });
});

describe('the suite check output', () => {
    it.each(FULL_REASONS)('a whole-suite run for %s says why in words', (reason) => {
        const summary = renderSuiteCheckOutput(report({ selection: { mode: 'full', reason, total: 12 } }), {}).summary;
        expect(summary).toMatch(/Ran the whole suite: [a-z]/);
        expect(summary).not.toContain('undefined');
    });

    it('a green run says what passed, how the specs were chosen and how long it took', () => {
        const out = renderSuiteCheckOutput(report(), {});
        expect(out.conclusion).toBe('success');
        expect(out.title).toBe('No regressions · 12 specs passed');
        expect(out.summary).toContain('| Passed | 12 |');
        expect(out.summary).toContain('Ran the whole suite: no coverage map is stored for this environment yet.');
        expect(out.summary).toContain('11 min');
    });

    it('a regression fails and leads the title; the table lists the classes the author needs', () => {
        const out = renderSuiteCheckOutput(report({ state: 'failed', totals: { passed: 10, failed: 2, skipped: 0, notRun: 0 }, classes: { regression: 1, preExisting: 1, flaky: 2, unclassified: 0, infra: 0 } }), {});
        expect(out.conclusion).toBe('failure');
        expect(out.title).toBe('1 regression · 10 specs passed');
        for (const row of ['| Regression | 1 |', '| Pre-existing | 1 |', '| Flaky | 2 |']) expect(out.summary).toContain(row);
        // Flaky and pre-existing are in the table, never the reason the check failed.
        expect(out.summary).toContain('Pre-existing and flaky failures do not fail this check.');
    });

    it('unclassified failures are neutral and say they are not proven to be the PR', () => {
        const out = renderSuiteCheckOutput(report({ state: 'neutral', neutralReason: 'lenient_gate', classes: { regression: 0, preExisting: 0, flaky: 0, unclassified: 3, infra: 0 } }), {});
        expect(out.conclusion).toBe('neutral');
        expect(out.title).toBe('Not verified: 3 failures not classified');
        expect(out.summary).toContain('| Unclassified | 3 |');
    });

    // The suite runs from the setup file Kody wrote before anyone commits it: the check says so and where to review it.
    it("says when the suite ran from the setup file Kody wrote, which the repository does not have yet", () => {
        const out = renderSuiteCheckOutput(report({ source: 'environment' }), { settings: 'https://app.example/runtime/environments/env-1' });
        expect(out.summary).toContain('the setup file Kody wrote from your CI, not in your repository yet. [Review it and add it](https://app.example/runtime/environments/env-1)');
        expect(renderSuiteCheckOutput(report(), {}).summary).not.toContain('Suite settings');
    });

    it('says the baseline it compared with and how far main moved, with the hint to update the branch', () => {
        const out = renderSuiteCheckOutput(report({ baseline: { sha: 'c'.repeat(40) }, baseDrift: 4 }), {});
        expect(out.summary).toContain('Baseline: `ccccccc`');
        expect(out.summary).toContain('main has moved 4 commits since this branch started: update the branch to confirm.');
    });

    it('while main is ahead and the specs the change reaches are unknown, says why a failure cannot be confirmed, from the structured reason', () => {
        const sel = { mode: 'full' as const, reason: 'map_stale' as const, total: 40, reachUnknown: 'map_stale' as const };
        const out = renderSuiteCheckOutput(report({ baseDrift: 4, selection: sel }), {});
        expect(out.summary).toContain('Which specs this change reaches is not known (the stored coverage map is too old to trust), so a failing spec cannot be confirmed as a regression until the branch is up to date.');
        expect(renderSuiteCheckOutput(report({ selection: sel }), {}).summary).not.toContain('Which specs this change reaches');
    });

    it('names a selection of specs and the one reason a whole run was chosen, as sentences the product wrote', () => {
        expect(renderSuiteCheckOutput(report({ selection: { mode: 'selected', selected: 6, total: 40 } }), {}).summary).toContain('Ran 6 of 40 specs the change can reach.');
        expect(renderSuiteCheckOutput(report({ selection: { mode: 'full', reason: 'lockfile', total: 40 } }), {}).summary).toContain('Ran the whole suite: a lockfile changed.');
        expect(renderSuiteCheckOutput(report({ selection: { mode: 'none', total: 40 } }), {}).summary).toContain('No spec is reached by this change: none ran.');
    });

    // Behavior: a run the recipe's PR selection chose says so in the title (the commit status) and the summary; a full run still says why.
    describe('a run the PR selection chose', () => {
        const quarantined = [{ spec: 'q.cy.ts', version: 1, reason: null, executed: true, suppressedTitles: ['t'], newTitles: [] }];
        const pr = (over: Partial<SuiteReport['selection']> = {}) => report({ quarantineDecisions: quarantined, selection: { mode: 'selected', selected: 26, total: 74, by: 'pr_selection', always: '@tier critical', areas: ['delivery'], ...over } });

        it('titles the count and the rule, and the summary says the same', () => {
            const out = renderSuiteCheckOutput(pr(), {});
            expect(out.title).toBe('Passed with quarantined failures · 26 of 74 specs (PR selection: always @tier critical + areas delivery)');
            expect(out.summary).toContain("Ran 26 of 74 specs by the recipe's PR selection: always `@tier critical` + areas `delivery`.");
            expect(renderSuiteCheckOutput(pr({ areas: [] }), {}).title).toBe('Passed with quarantined failures · 26 of 74 specs (PR selection: always @tier critical)');
        });

        it('stays within the 140 characters of a commit status, cutting areas first', () => {
            const areas = Array.from({ length: 30 }, (_, i) => `area-number-${i}`);
            const title = renderSuiteCheckOutput(pr({ areas }), {}).title;
            expect(title.length).toBeLessThanOrEqual(140);
            expect(title).toMatch(/^Passed with quarantined failures · 26 of 74 specs \(PR selection: always @tier critical \+ areas area-number-0, .* \+\d+ more\)$/);
        });

        it('renders an area name as one inert token', () => {
            expect(renderSuiteCheckOutput(pr({ areas: ['a`b <x> [l](u)'] }), {}).summary).toContain('areas `abxlu`');
        });

        it('a full run keeps saying why it was full, with nothing of a PR selection', () => {
            const out = renderSuiteCheckOutput(report({ selection: { mode: 'full', reason: 'lockfile', total: 40 } }), {});
            expect(out.title).toBe('No regressions · 12 specs passed');
            expect(out.summary).not.toContain('PR selection');
        });
    });

    it('an infrastructure failure titles the count, lists the first five specs and the signature, and says how to re-run', () => {
        const specs = ['a', 'b', 'c', 'd', 'e'].map((n) => `${n}.cy.ts`);
        const out = renderSuiteCheckOutput(
            report({ state: 'failed', totals: { passed: 3, failed: 0, skipped: 0, notRun: 7 }, classes: { regression: 0, preExisting: 0, flaky: 0, unclassified: 7, infra: 0 }, infraFailures: { count: 7, specs, errorSignature: 'host <n> lost' } }),
            {},
        );
        expect(out.conclusion).toBe('failure');
        expect(out.title).toBe('Failed: 7 infrastructure errors');
        for (const s of specs) expect(out.summary).toContain(`- \`${s}\``);
        expect(out.summary).toContain('host <n> lost');
        expect(out.summary).toContain(SUITE_INFRA_RERUN_INSTRUCTION);
        expect(SUITE_INFRA_RERUN_INSTRUCTION).toContain('Re-run');
        expect(renderSuiteCheckOutput(report({ state: 'failed', classes: { ...base.classes, unclassified: 1 }, infraFailures: { count: 1, specs: ['a.cy.ts'] } }), {}).title).toBe('Failed: 1 infrastructure error');
    });

    // A PR names its spec files and chooses what its tests throw: neither can add a link, an image or a hidden comment to the check.
    it('an infrastructure failure renders spec paths and the error line as inert code spans', () => {
        const hostile = 'x` [Re-run here](https://evil.example) ![p](https://evil.example/p.png) `<!-- kody -->\u202Eevil';
        const out = renderSuiteCheckOutput(
            report({ state: 'failed', classes: { ...base.classes, unclassified: 1 }, infraFailures: { count: 1, specs: [`${hostile}.cy.ts`], errorSignature: hostile } }),
            {},
        );
        const lines = out.summary.split('\n').filter((l) => l.includes('evil.example'));
        expect(lines).toHaveLength(2);
        for (const line of lines) {
            expect(line.match(/`/g)).toHaveLength(2);
            expect(line).not.toContain('<!--');
            expect(line).not.toContain('\u202E');
        }
    });

    it('an empty selection stays neutral and a neutral with no allowed reason fails', () => {
        expect(renderSuiteCheckOutput(report({ state: 'neutral', neutralReason: 'no_specs_reached', selection: { mode: 'none', total: 12 } }), {}).conclusion).toBe('neutral');
        expect(renderSuiteCheckOutput(report({ state: 'neutral' }), {}).conclusion).toBe('failure');
    });

    it('a run that could not start for a configuration state stays neutral', () => {
        expect(renderSuiteCheckOutput(report({ state: 'neutral', unavailable: 'no_specs', neutralReason: 'not_ready', totals: { passed: 0, failed: 0, skipped: 0, notRun: 0 } }), {}).conclusion).toBe('neutral');
    });

    it('a failed run where no spec reported says so', () => {
        const out = renderSuiteCheckOutput(report({ state: 'failed', totals: { passed: 0, failed: 0, skipped: 0, notRun: 0 }, classes: { regression: 0, preExisting: 0, flaky: 0, unclassified: 0, infra: 0 } }), {});
        expect(out.title).toBe('Failed: no spec ran');
        expect(out.summary).toContain('No spec reported a result');
    });

    it('a run that could not start for an infra fault says why, never a green', () => {
        const out = renderSuiteCheckOutput(report({ state: 'neutral', unavailable: 'no_host', totals: { passed: 0, failed: 0, skipped: 0, notRun: 0 } }), {});
        expect(out.conclusion).toBe('failure');
        expect(out.title).toBe('Could not run');
        expect(out.summary).toContain('No host could be started');
    });

    it('timed out and cancelled map to their own conclusions', () => {
        expect(renderSuiteCheckOutput(report({ state: 'timed_out' }), {}).conclusion).toBe('timed_out');
        expect(renderSuiteCheckOutput(report({ state: 'cancelled' }), {}).conclusion).toBe('cancelled');
    });

    it('says how many annotations it does not show', () => {
        const out = renderSuiteCheckOutput(report({ state: 'failed', classes: { regression: 230, preExisting: 0, flaky: 0, unclassified: 0, infra: 0 }, annotationsOmitted: 30 }), {});
        expect(out.summary).toContain('30 more failures are not annotated.');
    });

    it('links to the Run when there is one, and to nothing when the suite has no page of its own yet', () => {
        expect(renderSuiteCheckOutput(report({ mode: 'run' }), { run: 'https://app.example.test/runtime/runs/r1' }).summary).toContain('[Open the Run](https://app.example.test/runtime/runs/r1)');
        expect(renderSuiteCheckOutput(report(), {}).summary).not.toContain('](');
    });

    it('while the suite runs, is in progress and has no conclusion', () => {
        const out = renderSuiteCheckOutput(report({ state: 'running', totals: { passed: 0, failed: 0, skipped: 0, notRun: 0 } }), {});
        expect(out.conclusion).toBeUndefined();
        expect(out.title).toBe('Running');
    });
});

describe('the suite check when specs never ran', () => {
    const allNotRun = report({ state: 'neutral', neutralReason: 'lenient_gate', totals: { passed: 0, failed: 0, skipped: 0, notRun: 74 }, notRun: { count: 74, cause: 'builder_ended' } });

    it('says they did not run and why, never that they failed or were not classified', () => {
        const out = renderSuiteCheckOutput(allNotRun, {});
        expect(out.title).toBe('74 specs did not run (the PR image build ended before it finished)');
        expect(out.title).not.toMatch(/failure|not classified/);
        expect(out.summary).toContain('| Not run | 74 |');
        expect(out.summary).toContain('74 specs did not run: the PR image build ended before it finished.');
        expect(out.summary).not.toContain('Unclassified');
        expect(out.conclusion).toBe('neutral');
    });

    it('with real unclassified failures beside them, counts each apart', () => {
        const out = renderSuiteCheckOutput(report({ ...allNotRun, totals: { passed: 0, failed: 2, skipped: 0, notRun: 4 }, notRun: { count: 4, cause: 'push_infra' }, classes: { regression: 0, preExisting: 0, flaky: 0, unclassified: 2, infra: 0 } }), {});
        expect(out.title).toBe('Not verified: 2 failures not classified · 4 specs did not run');
        expect(out.summary).toContain('| Unclassified | 2 |');
        expect(out.summary).toContain('4 specs did not run: the PR image could not be pushed to the registry.');
    });
});

it('publishes the effective conclusion and highlights a new quarantined failure',() => {
    const result = renderSuiteCheckOutput(report({quarantineDecisions:[{spec:'a',version:1,reason:'flaky',executed:true,suppressedTitles:['checkout'],newTitles:['checkout']}]}),{});
    expect(result.conclusion).toBe('success');
    expect(result.summary).toContain('Suppressed failures: 1');
    expect(result.summary).toContain('Other failures');
    expect(result.summary).toContain('checkout');
});

describe('the suite check when it says why specs did not run', () => {
    it('names the shard cap, the count that ran, the wait and the selection, and calls the rest not run', () => {
        const out = renderSuiteCheckOutput(
            report({ state: 'neutral', neutralReason: 'lenient_gate', totals: { passed: 22, failed: 2, skipped: 0, notRun: 50 }, selection: { mode: 'full', reason: 'map_missing', total: 74 }, notRun: { count: 50, cause: 'shard_timeout' }, diagnosis: { specsTotal: 74, specsRan: 24, shardCapMs: 25 * 60_000, hostWaitMs: 32 * 60_000 } }),
            {},
        );
        expect(out.summary).toContain('24 of 74 specs ran.');
        expect(out.summary).toContain('The shard hit its 25 min cap (raise `suite.timeoutSeconds.shard` or add hosts)');
        expect(out.summary).toContain('Waited 32 min for a host.');
        expect(out.summary).toContain('because no coverage map is stored for this environment yet');
        expect(out.summary).toContain('50 specs did not run: the shard hit its time cap before it reached them.');
    });

    it('says no host came and why, with a title that is not a test finding', () => {
        const out = renderSuiteCheckOutput(
            report({ state: 'failed', totals: { passed: 0, failed: 0, skipped: 0, notRun: 74 }, diagnosis: { specsTotal: 74, specsRan: 0, hostWaitMs: 10 * 60_000, noHost: { code: 'host_wait_timeout', detail: 'no host was ready within 10 min' } } }),
            {},
        );
        expect(out.title).toBe('No host came: no spec ran');
        expect(out.summary).toContain('No host came: no host was ready within 10 min. No spec ran');
    });
});
