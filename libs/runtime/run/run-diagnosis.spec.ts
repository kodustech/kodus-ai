import { checkConclusionFor } from './run-state';
import { diagnoseRun, DIAGNOSIS_HOST_FAILURES, type RunDiagnosisInput } from './run-diagnosis';
import { BROWSER_REFUSAL_WORDS } from './browser-refusal-words';
import { hostFailureMessage } from './host-failure-words';
import { ReportDiagnosisSchema } from './run-report';

const base = (over: Partial<RunDiagnosisInput>): RunDiagnosisInput => ({ state: 'no_regressions', requestedAt: '2026-01-01T00:00:00.000Z', ...over });
const host = (reason: string): RunDiagnosisInput =>
    base({ state: 'could_not_boot', bootFailure: { signature: 'host_unavailable', title: 'The host for this Run could not be started', errorLine: `the host of pool p for this Run could not be started (${reason}); run it again` } });

describe('diagnoseRun', () => {
    it('says a tested Run was tested, with its phases', () => {
        const d = diagnoseRun(base({ capacityWaitMs: 60_000, bootMs: 300_000, bootingAt: '2026-01-01T00:01:00.000Z', phaseMs: { boot: 100_000, apply: 200_000 }, bootTiming: { base: { buildMs: 40_000 }, pr: { buildMs: 150_000 } }, endedAt: '2026-01-01T00:10:00.000Z' }));
        expect(d.cause).toBe('tested');
        expect(d.verdict).toMatch(/no regression/i);
        expect(d.phases).toEqual({ queueMs: 60_000, hostBootMs: 110_000, buildMs: 190_000, proofMs: 240_000 });
    });

    it("counts the Run's own queue before the wait for room in the queue phase, as the Run page's timeline does", () => {
        // 30 min in the worker's Run queue, then 3 min waiting for room: bootingAt is the moment both sides had room.
        const d = diagnoseRun(base({ capacityWaitMs: 180_000, bootingAt: '2026-01-01T00:33:00.000Z', endedAt: '2026-01-01T00:40:00.000Z' }));
        expect(d.phases.queueMs).toBe(33 * 60_000);
        // A Run that never booted keeps the wait it measured.
        expect(diagnoseRun(base({ capacityWaitMs: 90_000 })).phases.queueMs).toBe(90_000);
    });

    it('says a side killed for its memory needs the next machine size, never the uncovered list or a plain retry', () => {
        const oom = { side: 'pr' as const, signature: 'build_out_of_memory', title: 'The build ran out of memory (5795 MB per build)' };
        const partly = diagnoseRun(base({ state: 'partly_tested', bootFailure: oom }));
        expect(partly).toMatchObject({ verdict: 'Partly tested', cause: 'out_of_memory', causeText: 'this pull request did not boot: the build ran out of memory (5795 MB per build)' });
        expect(partly.fix).toBe("Give the environment the next machine size (Run the setup on the next size, on this page or in the environment's Machine size), let its setup finish, then run again.");
        expect(ReportDiagnosisSchema.safeParse(partly).success).toBe(true);
        for (const signature of ['out_of_memory', 'compose_up_oom']) {
            const d = diagnoseRun(base({ state: 'could_not_boot', bootFailure: { side: 'base', signature, title: 'A service ran out of memory' } }));
            expect(d).toMatchObject({ verdict: 'Could not test: the machine ran out of memory', cause: 'out_of_memory' });
            expect(d.causeText).toBe('the base did not boot: a service ran out of memory');
        }
        // Any other boot failure keeps its own words.
        expect(diagnoseRun(base({ state: 'partly_tested', bootFailure: { side: 'pr', signature: 'compose_up', title: 'x' } })).cause).toBe('partly_tested');
    });

    it('names a Run whose check asks for a code review "Review as code", as its check and its chip do', () => {
        const check = checkConclusionFor('partly_tested', { verdictState: 'partly_tested', findings: [], intendedFindings: [], forcedNeutral: [], unreachableOnly: true });
        const review = diagnoseRun(base({ state: 'partly_tested', testedEntryPoints: 0, check }));
        expect(review).toMatchObject({ verdict: 'Review as code', cause: 'partly_tested' });
        expect(review.fix).not.toMatch(/then run again/);
        expect(ReportDiagnosisSchema.safeParse(review).success).toBe(true);
        // The same title held at action_required (the org's fallback never applies, but a cause that needs action does) keeps its words.
        expect(diagnoseRun(base({ state: 'partly_tested', testedEntryPoints: 0, check: { ...check, conclusion: 'action_required' } })).verdict).toBe('Nothing tested');
        // A halted Run keeps its own words, whatever its check.
        expect(diagnoseRun(base({ state: 'halted', check })).verdict).toBe('Halted');
    });

    it('names a partly tested Run that compared none of the PR entry points "Nothing tested", as its check and its chip do', () => {
        const nothing = diagnoseRun(base({ state: 'partly_tested', testedEntryPoints: 0 }));
        expect(nothing).toMatchObject({ verdict: 'Nothing tested', cause: 'partly_tested', causeText: 'no entry point of the pull request had a check that compared both versions' });
        expect(ReportDiagnosisSchema.safeParse(nothing).success).toBe(true);
        // A specific cause keeps its own code and words; only the verdict says nothing was compared.
        const login = diagnoseRun(base({ state: 'partly_tested', testedEntryPoints: 0, uncovered: [{ reason: 'inconclusive', inconclusiveCause: 'not_authenticated' }] }));
        expect(login).toMatchObject({ verdict: 'Nothing tested', cause: 'not_authenticated' });
        const oom = diagnoseRun(base({ state: 'partly_tested', testedEntryPoints: 0, bootFailure: { side: 'pr', signature: 'build_out_of_memory', title: 'The build ran out of memory' } }));
        expect(oom).toMatchObject({ verdict: 'Nothing tested', cause: 'out_of_memory' });
        // Something compared, or a count nobody gave: still "Partly tested".
        expect(diagnoseRun(base({ state: 'partly_tested', testedEntryPoints: 2 }))).toMatchObject({ verdict: 'Partly tested', causeText: 'some entry points had no check or no conclusive result' });
        expect(diagnoseRun(base({ state: 'partly_tested' })).verdict).toBe('Partly tested');
        // Only a partly tested Run: a halted one has no verdict to qualify and keeps its own words.
        expect(diagnoseRun(base({ state: 'halted', testedEntryPoints: 0 })).verdict).toBe('Halted');
        expect(diagnoseRun(base({ state: 'no_regressions', testedEntryPoints: 0 })).verdict).toBe('Tested: no regression found');
    });

    it('explains a partly tested Run that lacked a login and says how to fix it', () => {
        const d = diagnoseRun(base({ state: 'partly_tested', uncovered: [{ reason: 'inconclusive', inconclusiveCause: 'not_authenticated' }] }));
        expect(d.cause).toBe('not_authenticated');
        // Only the PR side may have answered 401/403 (an intent probe on a route main does not serve): no claim about both.
        expect(d.causeText).not.toMatch(/both/);
        expect(d.fix).toContain('roles:');
        expect(d.fix).toContain('probe-roles');
    });

    it('says the sent test account was refused, not to add one, when the walled probe carried a role', () => {
        const d = diagnoseRun(base({ state: 'partly_tested', uncovered: [{ reason: 'inconclusive', inconclusiveCause: 'not_authenticated', refusedRole: 'admin' }] }));
        expect(d.cause).toBe('not_authenticated');
        expect(d.causeText).toContain('`admin` test account was sent and refused');
        expect(d.fix).toContain('Check the `admin` account');
        expect(d.fix).not.toContain('Add a');
    });

    it('explains a partly tested Run whose browser probes could not play, with the cause the cell named and its fix', () => {
        const d = diagnoseRun(base({ state: 'partly_tested', uncovered: [{ reason: 'inconclusive', inconclusiveCause: 'browser_not_played', browserRefusal: 'foreign_host' }] }));
        expect(d.cause).toBe('browser_not_played');
        expect(d.causeText).toContain('not part of this environment');
        expect(d.fix).toContain('recipe');
        expect(ReportDiagnosisSchema.safeParse(d).success).toBe(true);
        // A login wall and a browser cause together: the login wall (the developer's own fix) stays first.
        const both = diagnoseRun(base({ state: 'partly_tested', uncovered: [{ reason: 'inconclusive', inconclusiveCause: 'browser_not_played', browserRefusal: 'redirect' }, { reason: 'inconclusive', inconclusiveCause: 'not_authenticated' }] }));
        expect(both.cause).toBe('not_authenticated');
    });

    it('names a compose service the environment does not boot when a changed file belongs to it', () => {
        const d = diagnoseRun(base({ state: 'partly_tested', uncovered: [{ reason: 'no_probe', noProbeCause: 'service_not_booted', notBootedService: 'web' }] }));
        expect(d.causeText).toContain('`web` service');
        expect(d.fix).toContain('compose profile');
    });

    it('explains a partly tested Run whose routes the booted app did not serve, and sends the developer to the setup', () => {
        const d = diagnoseRun(base({ state: 'partly_tested', uncovered: [{ reason: 'inconclusive', inconclusiveCause: 'route_not_served' }] }));
        expect(d.cause).toBe('route_not_served');
        expect(d.causeText).toContain('does not serve it');
        expect(d.fix).toContain('Set the environment up again');
        expect(ReportDiagnosisSchema.safeParse(d).success).toBe(true);
    });

    it('explains a partly tested Run whose probe Kody could not prepare and never sent, with what it could not prepare', () => {
        const why = 'login password (E2E_PASSWORD of web) is shorter than 8 characters: too short to mask in an answer without damaging it';
        const d = diagnoseRun(base({ state: 'partly_tested', uncovered: [{ reason: 'inconclusive', inconclusiveCause: 'probe_not_sent', probeNotSent: why }] }));
        expect(d.cause).toBe('probe_not_sent');
        expect(d.causeText).toBe(`Kody could not prepare a check, so it never sent it: ${why}`);
        expect(d.fix).toContain('recipe');
        expect(ReportDiagnosisSchema.safeParse(d).success).toBe(true);
        // The longest text the report carries still fits the diagnosis.
        expect(ReportDiagnosisSchema.safeParse(diagnoseRun(base({ state: 'partly_tested', uncovered: [{ reason: 'inconclusive', inconclusiveCause: 'probe_not_sent', probeNotSent: 'x'.repeat(300) }] }))).success).toBe(true);
    });

    it('explains a partly tested Run with no named cause', () => {
        expect(diagnoseRun(base({ state: 'partly_tested' })).cause).toBe('partly_tested');
    });

    it('explains a capacity timeout', () => {
        const d = diagnoseRun(base({ state: 'timed_out', timeoutCause: 'capacity', capacityWaitMs: 1_800_000 }));
        expect(d.cause).toBe('capacity_timeout');
        expect(d.causeText).toMatch(/30 minutes/);
    });

    it.each(DIAGNOSIS_HOST_FAILURES)('names the host failure %s with its own cause and fix', (reason) => {
        const d = diagnoseRun(host(reason));
        expect(d.cause).toBe(`host_${reason}`);
        expect(d.fix.length).toBeGreaterThan(10);
    });

    // Dev stack 2026-12-17: a provider account refusal (402) read as the operator's to check and named nobody's side.
    it("says a provider refusal is Kodus's side, with nothing to change and when running it again helps", () => {
        const d = diagnoseRun(base({ state: 'could_not_boot', bootFailure: { signature: 'host_unavailable', title: 't', errorLine: hostFailureMessage('provider_refused') } }));
        expect(d.cause).toBe('host_provider_refused');
        expect(d.causeText).toContain("Kodus's side");
        expect(d.fix).toMatch(/^Nothing to change on your side/);
        expect(d.fix).toContain('later');
        expect(`${d.verdict} ${d.causeText} ${d.fix}`).not.toMatch(/operator|provider_refused|pool/);
    });

    it.each(DIAGNOSIS_HOST_FAILURES)('reads the host failure %s back from the message the worker writes', (reason) => {
        expect(diagnoseRun(base({ state: 'could_not_boot', bootFailure: { signature: 'host_unavailable', title: 't', errorLine: hostFailureMessage(reason) } })).cause).toBe(
            reason === 'template_failed' ? 'setup_failed' : `host_${reason}`,
        );
    });

    // The template the Run waited for could not be made for a reason on Kodus's side (its image bake failed): the Run says so,
    // never that the environment's setup failed, and never asks the user to change anything.
    it("says a template Kodus could not make is on Kodus's side, retried by itself, never the setup", () => {
        const d = diagnoseRun(base({ state: 'could_not_boot', bootFailure: { signature: 'host_unavailable', title: "Kodus could not start a machine: the problem is on Kodus's side", logTail: [hostFailureMessage('template_unavailable')] } }));
        expect(d.cause).toBe('host_template_unavailable');
        expect(d.causeText).toContain("Kodus's side");
        expect(d.fix).toMatch(/^Nothing to change on your side/);
        expect(d.fix).toMatch(/automatically/);
        expect(`${d.verdict} ${d.causeText} ${d.fix}`).not.toMatch(/setup failed|fix the setup|template_unavailable/i);
    });

    // The projection keeps a host failure's message in logTail, not errorLine (it has no "error" in it): before, every real
    // host failure read as the generic one, whatever the fleet's reason.
    it('reads the host failure from the log tail, where the projection keeps the message', () => {
        const d = diagnoseRun(base({ state: 'could_not_boot', bootFailure: { signature: 'host_unavailable', title: 'The machine for this could not be started', logTail: [hostFailureMessage('account_too_small')] } }));
        expect(d.cause).toBe('host_account_too_small');
        const setup = diagnoseRun(base({ state: 'could_not_boot', bootFailure: { signature: 'host_unavailable', title: "The environment's setup failed, so this Run had nothing to start from", logTail: [hostFailureMessage('template_failed')] } }));
        expect(setup.cause).toBe('setup_failed');
    });

    it('treats an unknown host reason as a generic host failure', () => {
        expect(diagnoseRun(host('something_new')).cause).toBe('host_unavailable');
    });

    it('explains a failed setup', () => {
        const d = diagnoseRun(base({ state: 'could_not_boot', bootFailure: { signature: 'host_unavailable', title: 'x', errorLine: "the environment's setup failed: the template ended failed" } }));
        expect(d.cause).toBe('setup_failed');
    });

    it('explains a build that failed to boot with the blocker title', () => {
        const d = diagnoseRun(base({ state: 'could_not_boot', bootFailure: { signature: 'build:x', title: 'A build step failed' } }));
        expect(d.cause).toBe('boot_failed');
        expect(d.causeText).toContain('A build step failed');
    });

    it('flags a slow build whose cache import errored', () => {
        const d = diagnoseRun(base({ phaseMs: { boot: 60_000, apply: 660_000 }, bootTiming: { pr: { buildMs: 650_000 } }, buildCache: [{ side: 'pr', imported: 'error', exported: 'landed' }] }));
        expect(d.cause).toBe('tested');
        expect(d.notes.map((n) => n.code)).toEqual(expect.arrayContaining(['cache_import_error']));
        expect(d.notes[0].cause).toMatch(/11 minutes/);
    });

    // The diagnosis of a capacity wait and of an internal error goes into the PR comment: it told the customer that "the operator
    // can raise the pool size" and "should read the Run trace", words of Kodus's own operations, and no move of theirs.
    it('never tells the customer about operators, pools or Run traces, and says when the move is not theirs', () => {
        const ds = [
            diagnoseRun(base({ state: 'timed_out', timeoutCause: 'capacity', capacityWaitMs: 1_800_000 })),
            diagnoseRun(base({ state: 'errored', errorCause: 'worker_crashed' })),
            diagnoseRun(base({ buildCache: [{ side: 'base', imported: 'hit', exported: 'failed' }] })),
            ...DIAGNOSIS_HOST_FAILURES.map((r) => diagnoseRun(host(r))),
        ];
        const texts = [...ds.flatMap((d) => [d.causeText, d.fix, ...d.notes.flatMap((n) => [n.cause, n.fix])]), ...Object.values(BROWSER_REFUSAL_WORDS).map((w) => w.fix)];
        for (const t of texts) expect(t).not.toMatch(/\boperator\b|\bpool\b|Run trace|cache registry|docs\/runtime/i);
        expect(ds[0].fix).toMatch(/^Nothing to change in the pull request/);
        expect(ds[1].fix).toMatch(/^Nothing to change on your side/);
        expect(ds[2].notes.find((n) => n.code === 'cache_export_failed')?.fix).toMatch(/^Nothing to change on your side/);
    });

    it('explains a cancelled Run', () => {
        expect(diagnoseRun(base({ state: 'cancelled' })).cause).toBe('cancelled');
    });
    it.each([
        ['a boot error line far past the report bound', base({ state: 'could_not_boot', bootFailure: { signature: 'build_failed', title: 'A build step failed', errorLine: 'x'.repeat(5000) } })],
        ['five long denied egress hosts', base({ state: 'partly_tested', prEgressDenied: { hosts: Array.from({ length: 5 }, (_, n) => `${'h'.repeat(240)}${n}.example`) } })],
        ['a long internal error cause', base({ state: 'errored', errorCause: 'e'.repeat(2000) })],
        ['a fractional wait past a day', base({ state: 'timed_out', timeoutCause: 'capacity', capacityWaitMs: 90_000_000.5, bootingAt: '2026-01-01T00:00:00.000Z', bootMs: 0.5, endedAt: '2026-01-03T00:00:00.000Z' })],
    ])('always fits the report schema: %s', (_name, input) => {
        expect(ReportDiagnosisSchema.safeParse(diagnoseRun(input)).success).toBe(true);
    });
});

describe('an account the machines could not receive', () => {
    const partly = (over: any) => diagnoseRun(base({ state: 'partly_tested', testedEntryPoints: 0, undeliveredAccounts: ['admin'], ...over }));
    it.each([
        ['declined for a login', { reason: 'no_probe', noProbeCause: 'planner_declined', declinedCause: 'needs_login' }],
        ['a login wall', { inconclusiveCause: 'not_authenticated' }],
        ['a probe that names it', { inconclusiveCause: 'probe_not_sent', probeNotSent: 'the role "admin" is withheld' }],
    ])('is the cause, never an account to create (%s)', (_how, uncovered) => {
        const d = partly({ uncovered: [uncovered] });
        expect(d.causeText).toContain('could not reach the test machines');
        expect(d.fix).toContain('Nothing in the pull request causes it');
        // Said once: the note repeats a cause only when another one leads.
        expect(d.notes.filter((n) => n.code === 'accounts_not_delivered')).toEqual([]);
        const without = partly({ uncovered: [uncovered], undeliveredAccounts: undefined });
        expect(without.causeText).not.toContain('could not reach the test machines');
    });
    it('is not the cause of a check another role stopped, nor of an account that was sent and refused', () => {
        expect(partly({ uncovered: [{ inconclusiveCause: 'probe_not_sent', probeNotSent: 'the role "viewer" has no value' }] }).causeText).toContain('viewer');
        expect(partly({ uncovered: [{ inconclusiveCause: 'not_authenticated', refusedRole: 'viewer' }] }).causeText).toContain('was sent and refused');
    });
});
