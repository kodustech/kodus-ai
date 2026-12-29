import { INTENT_AUTH_REFUSED } from '@libs/runtime/gate/stated-intent';
import { BROWSER_REFUSALS } from '@libs/runtime/contracts/enums';
import { decideRunVerdict, RuntimeRunReportSchema } from '@libs/runtime/run';
import { BROWSER_REFUSAL_WORDS } from '@libs/runtime/run/run-report';
import { renderCheckOutput, renderReportComment } from '@libs/runtime-publish/domain/render-runtime-comment';

import { attributeToNotBootedServices, bootBlockerOf, buildReport, noProbeCauseOf, ownEntryPoints, probeNotSentOf, uncoveredByBoot, uncoveredOf, unreachableTargetOf } from './report';

import { provedPair } from '@libs/runtime/run/testing/proved-pair';

const probe = (entryPoint: string, verdict: any) => ({ probeId: entryPoint, entryPoint, verdict, reason: 'r', proof: provedPair() }) as any;

describe('uncoveredOf', () => {
    it('carries an exercised pre-existing failure from verdict through report and publication', () => {
        const probes = [probe('GET /cart', 'pre_existing')];
        const outcome = decideRunVerdict({ entryPoints: ['GET /cart'], probes });
        const report = buildReport({ req: { requestedAt: '2026-11-06T18:00:00.000Z', headSha: 'a'.repeat(40), trigger: 'pull_request' }, state: outcome.verdictState, verdictState: outcome.verdictState, probes, steps: [], uncovered: outcome.uncoveredEntryPoints });
        expect(report.uncovered).toEqual([{ entryPoint: 'GET /cart', reason: 'pre_existing' }]);
        expect(RuntimeRunReportSchema.safeParse(report).success).toBe(true);
        const comment = renderReportComment(report, {});
        expect(comment).toContain('The same failure was observed on both versions');
        expect(comment).not.toContain('No request Kody sent');
        const check = renderCheckOutput(report, {});
        expect(check.conclusion).toBe('action_required');
        expect(check.summary).toContain('existing failure on both versions');
        expect(check.summary).not.toContain('not reached by any request');
    });

    // Behavior: the same 4xx on both sides settles nothing: the entry point stays uncovered, the Run partly tested, and the report says why.
    it('keeps an entry point uncovered when both sides refused the request the same way, with its own cause', () => {
        const refused = { ...probe('POST /orders', 'not_reproduced'), sameClientError: 422 };
        const outcome = decideRunVerdict({ entryPoints: ['POST /orders'], probes: [refused] });
        expect(outcome.verdictState).toBe('partly_tested');
        expect(outcome.uncoveredEntryPoints).toEqual(['POST /orders']);
        expect(uncoveredOf([refused], ['POST /orders'])).toEqual([{ entryPoint: 'POST /orders', reason: 'no_probe', noProbeCause: 'validation_only' }]);
        const built = buildReport({ req: { requestedAt: '2026-11-06T18:00:00.000Z', headSha: 'a'.repeat(40), trigger: 'pull_request' }, state: outcome.verdictState, verdictState: outcome.verdictState, probes: [refused], steps: [], uncovered: outcome.uncoveredEntryPoints });
        const report = { ...built, uncovered: uncoveredOf([refused], ['POST /orders']) };
        const parsed = RuntimeRunReportSchema.safeParse(report);
        expect(parsed.success ? [] : parsed.error.issues.map((i) => i.path.join('.'))).toEqual([]);
        expect(renderReportComment(report, {})).toContain('refused the same way on both sides');
    });

    it('names the missing credential for an intent probe the PR\'s authentication refused before what the text describes', () => {
        const refused = { ...probe('POST /things/changed', 'inconclusive'), reason: INTENT_AUTH_REFUSED };
        expect(uncoveredOf([refused], ['POST /things/changed'])).toEqual([{ entryPoint: 'POST /things/changed', reason: 'inconclusive', inconclusiveCause: 'not_authenticated' }]);
    });

    // Behavior: where the PR says the route needs no login and the app still refused it, adding a role is not the fix: never that hint.
    it('never asks for a role on a route whose claim that it needs no login failed on the 401/403', () => {
        const bothRefused = 'the request was refused before the handler on both sides (status 401): the probe needs a credential';
        const claim = { probeId: 'intent-1', quote: '`GET /things/public` no longer requires a login.', source: 'description', assertions: 1, held: 0, inconclusive: 0, rounds: 3, failures: [{ assertion: 'status == 200', expected: 'status 200', received: 'status 401' }] };
        const planned = { ...probe('GET /things/public', 'inconclusive'), probeId: 'p-1', reason: bothRefused, statedIntents: [{ ...claim, probeId: 'intent-1' }] };
        const intent = { ...probe('GET /things/public', 'intent_mismatch'), probeId: 'intent-1', source: 'intent', statedIntents: [claim] };
        expect(uncoveredOf([planned, intent], ['GET /things/public'])).toEqual([{ entryPoint: 'GET /things/public', reason: 'inconclusive' }]);
        // A claim that does not speak of authentication keeps the hint.
        const other = { ...planned, statedIntents: [{ ...claim, quote: '`GET /things/public` lists each thing.' }] };
        expect(uncoveredOf([other], ['GET /things/public'])).toEqual([{ entryPoint: 'GET /things/public', reason: 'inconclusive', inconclusiveCause: 'not_authenticated' }]);
    });

    // Behavior: a probe the gate left inconclusive because both sides refused it with 401 or 403 says it could not authenticate, so the user knows what to add.
    it('names the missing credential when both sides refused every round with 401 or 403, and not for other inconclusive reasons', () => {
        const refused = { ...probe('PATCH /order/:orderId', 'inconclusive'), reason: 'the request was refused before the handler on both sides (status 401): the probe needs a credential' };
        const varied = { ...probe('POST /order', 'inconclusive'), reason: 'PR rounds keep disagreeing' };
        const missingPath = { ...probe('GET /x', 'inconclusive'), reason: 'the request was refused before the handler on both sides (status 404): the probe needs the served path' };
        const out = uncoveredOf([refused, varied, missingPath], ['PATCH /order/:orderId', 'POST /order', 'GET /x']);
        expect(out).toEqual([
            { entryPoint: 'PATCH /order/:orderId', reason: 'inconclusive', inconclusiveCause: 'not_authenticated' },
            { entryPoint: 'POST /order', reason: 'inconclusive' },
            { entryPoint: 'GET /x', reason: 'inconclusive', inconclusiveCause: 'route_not_served' },
        ]);
        const outcome = decideRunVerdict({ entryPoints: ['PATCH /order/:orderId'], probes: [refused] });
        expect(outcome.verdictState).toBe('partly_tested');
        const built = buildReport({ req: { requestedAt: '2026-11-06T18:00:00.000Z', headSha: 'a'.repeat(40), trigger: 'pull_request' }, state: outcome.verdictState, verdictState: outcome.verdictState, probes: [refused], steps: [], uncovered: outcome.uncoveredEntryPoints });
        const report = { ...built, uncovered: [out[0]] };
        expect(RuntimeRunReportSchema.safeParse(report).success).toBe(true);
        const comment = renderReportComment(report, {});
        expect(comment).toContain('could not authenticate');
        expect(comment).toContain('Add a Header / Token test account under Test Accounts & Auth');
        expect(comment).toContain('An email and password account signs in Flows, not probes');
        expect(comment).not.toContain('could not establish a reliable comparison');
        expect(renderCheckOutput(report, {}).summary).toContain('not authenticated');
    });

    // Behavior: a walled probe that carried a role was sent a credential and refused: the comment points at that account, not at adding one.
    it('names the refused test account when the walled probe carried a role', () => {
        const walled = { ...probe('POST /billing', 'inconclusive'), reason: 'the request was refused before the handler on both sides (status 401): the probe needs a credential' };
        const bare = { ...probe('GET /me', 'inconclusive'), reason: walled.reason };
        const roles: Record<string, string> = { 'POST /billing': 'admin', 'GET /me': 'Not A Role' };
        const out = uncoveredOf([walled, bare], ['POST /billing', 'GET /me'], false, undefined, undefined, undefined, (id) => roles[id]);
        expect(out).toEqual([
            { entryPoint: 'POST /billing', reason: 'inconclusive', inconclusiveCause: 'not_authenticated', refusedRole: 'admin' },
            { entryPoint: 'GET /me', reason: 'inconclusive', inconclusiveCause: 'not_authenticated' },
        ]);
        const outcome = decideRunVerdict({ entryPoints: ['POST /billing', 'GET /me'], probes: [walled, bare] });
        const built = buildReport({ req: { requestedAt: '2026-12-18T18:00:00.000Z', headSha: 'a'.repeat(40), trigger: 'pull_request' }, state: outcome.verdictState, verdictState: outcome.verdictState, probes: [walled, bare], steps: [], uncovered: outcome.uncoveredEntryPoints });
        const report = { ...built, uncovered: out };
        expect(RuntimeRunReportSchema.safeParse(report).success).toBe(true);
        const comment = renderReportComment(report, {});
        expect(comment).toContain('Kody sent the `admin` test account to `POST /billing` and the app refused it');
        expect(comment).toContain('The probe for `GET /me` could not authenticate');
        expect(RuntimeRunReportSchema.safeParse({ ...report, uncovered: [{ ...out[0], refusedRole: 'Bad Role' }] }).success).toBe(false);
    });

    // Behavior: a route the changed code declares that both sides answered 404 on every round says the booted app does not serve it (QA 12/12: a recipe proven before the server existed), not "check the Run details".
    it('says the booted app does not serve the route when both sides answered 404 or 405 on every round, and points at the setup', () => {
        const notServed = { ...probe('GET /products', 'inconclusive'), reason: 'the request was refused before the handler on both sides (status 404): the probe needs the served path' };
        const noMethod = { ...probe('DELETE /products', 'inconclusive'), reason: 'the request was refused before the handler on both sides (status 405): the probe needs the served path' };
        const out = uncoveredOf([notServed, noMethod], ['GET /products', 'DELETE /products']);
        expect(out.map((u) => u.inconclusiveCause)).toEqual(['route_not_served', 'route_not_served']);
        const outcome = decideRunVerdict({ entryPoints: ['GET /products'], probes: [notServed] });
        const built = buildReport({ req: { requestedAt: '2026-12-12T18:00:00.000Z', headSha: 'a'.repeat(40), trigger: 'pull_request' }, state: outcome.verdictState, verdictState: outcome.verdictState, probes: [notServed], steps: [], uncovered: outcome.uncoveredEntryPoints });
        const report = { ...built, uncovered: [out[0]] };
        expect(RuntimeRunReportSchema.safeParse(report).success).toBe(true);
        const comment = renderReportComment(report, { settings: 'https://app.example/settings' });
        expect(comment).toContain('the app Kody booted does not serve it');
        expect(comment).toContain('[set it up again](https://app.example/settings)');
        expect(comment).not.toContain('could not establish a reliable comparison');
        expect(renderCheckOutput(report, {}).summary).toContain('not served by the booted app');
    });

    // Behavior: the same 4xx on both sides is real coverage of a validator the PR changed, but only with evidence the changed lines ran.
    it('settles a same-4xx probe when the Run measured the changed lines running, and keeps it uncovered otherwise', () => {
        const refused = { ...probe('POST /orders', 'not_reproduced'), sameClientError: 422 };
        const run = (exercised: any) => decideRunVerdict({ entryPoints: ['POST /orders'], probes: [refused], ...(exercised ? { exercised } : {}) });
        // measured, changed lines ran above the threshold: settles as before
        expect(run({ exercised: 3, changed: 4, threshold: 0.5, measured: true, language: 'typescript' }).verdictState).toBe('no_regressions');
        // unmeasured (unsupported language, no source map, no answer): conservative
        for (const exercised of [undefined, { exercised: 0, changed: 0, threshold: 0.5, measured: false }, { exercised: 0, changed: 0, threshold: 0.5, measured: false, reason: 'no_source_map' }]) {
            const out = run(exercised);
            expect(out.verdictState).toBe('partly_tested');
            expect(out.uncoveredEntryPoints).toEqual(['POST /orders']);
        }
        // measured but the changed lines did not run (even with threshold 0): validation only
        for (const threshold of [0.5, 0]) {
            expect(run({ exercised: 0, changed: 4, threshold, measured: true, language: 'typescript' }).uncoveredEntryPoints).toEqual(['POST /orders']);
        }
        // measured, some ran but below the threshold: still not settled by the refusal
        expect(run({ exercised: 1, changed: 4, threshold: 0.5, measured: true, language: 'typescript' }).uncoveredEntryPoints).toEqual(['POST /orders']);
    });

    // Behavior: another probe that really ran the change settles the entry point as before; a 200 on both sides settles as before.
    it('settles an entry point a second probe covered, and one answered 200 on both sides', () => {
        const refused = { ...probe('POST /orders', 'not_reproduced'), sameClientError: 422 };
        expect(decideRunVerdict({ entryPoints: ['POST /orders'], probes: [refused, probe('POST /orders', 'not_reproduced')] }).verdictState).toBe('no_regressions');
        expect(decideRunVerdict({ entryPoints: ['POST /orders'], probes: [probe('POST /orders', 'not_reproduced')] }).verdictState).toBe('no_regressions');
    });

    // Behavior: 422 on base against 200 on the PR is a finding, not validation-only.
    it('still reports a finding when the two sides answered differently', () => {
        const differs = { ...probe('POST /orders', 'finding'), intent: 'unintended', findingKind: 'behavior_change', statusChange: { base: 422, pr: 200 } };
        expect(decideRunVerdict({ entryPoints: ['POST /orders'], probes: [differs] }).verdictState).toBe('regression');
    });

    it('keeps an undecided comparison as the cause ahead of another pre-existing failure', () => {
        expect(uncoveredOf([probe('GET /cart', 'pre_existing'), probe('GET /cart', 'inconclusive')], ['GET /cart'])).toEqual([{ entryPoint: 'GET /cart', reason: 'inconclusive' }]);
    });

    it('gives the reason from the probe that reached the entry point, else not reached or no probe', () => {
        const probes = [probe('GET /a', 'inconclusive'), probe('GET /b', 'blocker')];
        expect(uncoveredOf(probes, ['GET /a', 'GET /b', 'GET /c'])).toEqual([
            { entryPoint: 'GET /a', reason: 'inconclusive' },
            { entryPoint: 'GET /b', reason: 'blocker' },
            { entryPoint: 'GET /c', reason: 'no_probe' },
        ]);
        expect(uncoveredOf([], ['GET /c'], true)).toEqual([{ entryPoint: 'GET /c', reason: 'not_reached' }]);
    });

    it('is what the report says, so the PR comment and the Run page agree', () => {
        const probes = [probe('GET /a', 'inconclusive')];
        const report = buildReport({ req: { requestedAt: '2026-11-06T18:00:00.000Z', headSha: 'a'.repeat(40), trigger: 'pull_request' }, state: 'partly_tested' as any, probes, steps: [], uncovered: ['GET /a', 'GET /c'] });
        expect(report.uncovered).toEqual(uncoveredOf(probes, ['GET /a', 'GET /c']));
    });
});

const req = { requestedAt: '2026-11-06T18:00:00.000Z', headSha: 'a'.repeat(40), trigger: 'pull_request' as const };

// Behavior: a planned probe the worker could not prepare on main (the recipe's login or a role unreadable, a given request
// refused) was never sent; its entry point says why, in the worker's words, which name a field and a variable, never a value.
describe('a planned probe that was never sent', () => {
    const why = 'login password (E2E_PASSWORD of web) is shorter than 8 characters: too short to mask in an answer without damaging it';
    const planned = [{ entryPoint: 'GET /profile', probe: { id: 'profile-page' } }];

    it("reads main's preparation failure of the probe planned for the entry point, and nothing from a PR-only failure", () => {
        expect(probeNotSentOf(planned, [{ probeId: 'profile-page', side: 'base', given: why }], 'GET /profile')).toBe(why);
        expect(probeNotSentOf(planned, [{ probeId: 'profile-page', side: 'pr', given: why }], 'GET /profile')).toBeUndefined();
        expect(probeNotSentOf(planned, [{ probeId: 'profile-page', side: 'base' }], 'GET /profile')).toBeUndefined();
        expect(probeNotSentOf(planned, [{ probeId: 'profile-page', side: 'base', given: why }], 'GET /orders')).toBeUndefined();
        expect(probeNotSentOf(planned, [{ probeId: 'profile-page', side: 'base', given: 'x'.repeat(500) }], 'GET /profile')).toHaveLength(300);
    });

    it('names the cause on the uncovered entry, the PR comment and the check, instead of "no probe reached it"', () => {
        const steps = [{ probeId: 'profile-page', side: 'base' as const, given: why }];
        const out = uncoveredOf([], ['GET /profile', 'GET /orders'], false, undefined, undefined, (e) => probeNotSentOf(planned, steps, e));
        expect(out).toEqual([
            { entryPoint: 'GET /profile', reason: 'inconclusive', inconclusiveCause: 'probe_not_sent', probeNotSent: why },
            { entryPoint: 'GET /orders', reason: 'no_probe' },
        ]);
        const built = buildReport({ req: { requestedAt: '2026-11-06T18:00:00.000Z', headSha: 'a'.repeat(40), trigger: 'pull_request' }, state: 'partly_tested' as any, verdictState: 'partly_tested', probes: [], steps: [], uncovered: ['GET /profile'] });
        const report = { ...built, uncovered: [out[0]] };
        const parsed = RuntimeRunReportSchema.safeParse(report);
        expect(parsed.success ? [] : parsed.error.issues.map((i) => i.path.join('.'))).toEqual([]);
        const comment = renderReportComment(report, {});
        expect(comment).toContain(`Kody did not send the probe for \`GET /profile\`: it could not prepare it (\`${why}\`).`);
        expect(comment).toContain(`\`GET /profile\`: the probe was not sent: \`${why}\``);
        expect(comment).not.toContain('No request Kody sent reached');
        expect(comment).not.toContain('could not establish a reliable comparison');
        expect(renderCheckOutput(report, {}).summary).toContain('1 probe not sent');
    });

    it('keeps the schema backward compatible: a stored entry without the new fields still parses, and the text is bounded', () => {
        const built = buildReport({ req: { requestedAt: '2026-11-06T18:00:00.000Z', headSha: 'a'.repeat(40), trigger: 'pull_request' }, state: 'partly_tested' as any, verdictState: 'partly_tested', probes: [], steps: [], uncovered: ['GET /a'] });
        expect(RuntimeRunReportSchema.safeParse({ ...built, uncovered: [{ entryPoint: 'GET /a', reason: 'inconclusive' }] }).success).toBe(true);
        expect(RuntimeRunReportSchema.safeParse({ ...built, uncovered: [{ entryPoint: 'GET /a', reason: 'inconclusive', inconclusiveCause: 'probe_not_sent', probeNotSent: 'x'.repeat(301) }] }).success).toBe(false);
    });
});

describe('blocker causes', () => {
    it("carries a blocker probe's kind and variable name to its uncovered entry point", () => {
        const probes = [{ ...probe('POST /pay', 'blocker'), blocker: { kind: 'missing_env', name: 'PAYMENTS_TEST_KEY' } }];
        expect(uncoveredOf(probes, ['POST /pay'])).toEqual([
            { entryPoint: 'POST /pay', reason: 'blocker', blocker: { kind: 'missing_env', name: 'PAYMENTS_TEST_KEY' } },
        ]);
    });

    it('drops a name that is not a variable name, and a name on any kind but missing_env', () => {
        const bad = [{ ...probe('POST /a', 'blocker'), blocker: { kind: 'missing_env', name: 'sk_live=abc' } }];
        const other = [{ ...probe('POST /a', 'blocker'), blocker: { kind: 'toolchain', name: 'NODE' } }];
        expect(uncoveredOf(bad, ['POST /a'])[0].blocker).toEqual({ kind: 'missing_env' });
        expect(uncoveredOf(other, ['POST /a'])[0].blocker).toEqual({ kind: 'toolchain' });
    });

    it('reads the variable from the boot blocker the catalog classifies, from the log line or the cell kind', () => {
        expect(bootBlockerOf([{ kind: 'compose_up', signature: 'compose_up', message: 'Error: PAYMENTS_TEST_KEY is not set' }])).toEqual({
            kind: 'missing_env',
            name: 'PAYMENTS_TEST_KEY',
        });
        expect(bootBlockerOf([{ kind: 'missing_env', signature: 'PAYMENTS_KEY', message: 'the app needs a fake' }])).toEqual({ kind: 'missing_env', name: 'PAYMENTS_KEY' });
        expect(bootBlockerOf([{ kind: 'compose_up', signature: 'compose_up', message: 'exit 1' }])).toEqual({ kind: 'unknown' });
        expect(bootBlockerOf([])).toBeUndefined();
    });

    it('marks every entry point of a Run that could not boot as blocked by that cause, and the report says it fails on main', () => {
        const uncovered = uncoveredByBoot(['GET /a', 'POST /pay'], { kind: 'missing_env', name: 'PAYMENTS_TEST_KEY' });
        expect(uncovered.every((u) => u.reason === 'blocker' && u.blocker?.name === 'PAYMENTS_TEST_KEY')).toBe(true);
        const report = buildReport({ req, state: 'could_not_boot', verdictState: 'could_not_boot', probes: [], steps: [], uncovered: ['GET /a', 'POST /pay'], uncoveredDetail: uncovered });
        expect(report.uncovered).toEqual(uncovered);
        expect(report.bootFailure).toEqual({ failsOnBase: true, kind: 'missing_env' });
        expect(RuntimeRunReportSchema.safeParse(report).success).toBe(true);
    });

    it('a Run that could not boot says where the boot was: the phases of its boot failure reach the report, which still validates', () => {
        const uncovered = uncoveredByBoot(['GET /a'], { kind: 'resources' });
        const phases = [{ name: 'yarn install', ms: 900_000, running: true as const }, { name: 'pull image', ms: 20_000 }];
        const boot = { side: 'base' as const, kind: 'resources' as const, signature: 'boot_timeout', title: 't', logTail: [], at: '2026-11-06T12:00:00.000Z', phases };
        const report = buildReport({ req, state: 'could_not_boot', verdictState: 'could_not_boot', probes: [], steps: [], uncovered: ['GET /a'], uncoveredDetail: uncovered, bootFailure: boot });
        expect(report.bootFailure).toEqual({ failsOnBase: true, kind: 'resources', phases });
        expect(RuntimeRunReportSchema.safeParse(report).success).toBe(true);
    });

    it('a dependency-only PR that could not boot keeps the boot failure: with no uncovered path, the kind comes from the boot', () => {
        const boot = { side: 'base' as const, kind: 'toolchain' as const, signature: 'compose_up', title: 't', logTail: [], at: '2026-11-06T12:00:00.000Z' };
        const report = buildReport({ req, state: 'could_not_boot', verdictState: 'could_not_boot', probes: [], steps: [], uncovered: [], uncoveredDetail: [], bootFailure: boot });
        expect(report.bootFailure).toEqual({ failsOnBase: true, kind: 'toolchain' });
        expect(RuntimeRunReportSchema.safeParse(report).success).toBe(true);
        expect(renderReportComment(report, {})).toContain('the toolchain does not match');
    });

    // A boot that outlived its wait is kind resources: without its cause, a dependency-only PR (no uncovered path) was told
    // the machine ran out of resources, in the comment and in the check.
    it('a base boot that outlived its wait keeps its cause, and never reads as a machine out of resources', () => {
        const boot = { side: 'base' as const, kind: 'resources' as const, signature: 'boot_timeout', title: 't', logTail: [], at: '2026-11-06T12:00:00.000Z' };
        const report = buildReport({ req, state: 'could_not_boot', verdictState: 'could_not_boot', probes: [], steps: [], uncovered: [], uncoveredDetail: [], bootFailure: boot });
        expect(report.bootFailure).toEqual({ failsOnBase: true, kind: 'resources', cause: 'boot_timeout' });
        expect(RuntimeRunReportSchema.safeParse(report).success).toBe(true);
        for (const text of [renderReportComment(report, {}), renderCheckOutput(report, {}).summary]) {
            expect(text).not.toContain('ran out of resources');
            expect(text).toContain("Fails on this pull request's base too: the boot did not finish within its wait.");
        }
        // With an uncovered path, its blocker gives both the kind and the cause.
        const evicted = uncoveredByBoot(['GET /a'], { kind: 'resources', cause: 'build_state_evicted' });
        const withPath = buildReport({ req, state: 'could_not_boot', verdictState: 'could_not_boot', probes: [], steps: [], uncovered: ['GET /a'], uncoveredDetail: evicted, bootFailure: boot });
        expect(withPath.bootFailure).toMatchObject({ kind: 'resources', cause: 'build_state_evicted' });
        expect(renderReportComment(withPath, {})).not.toContain('ran out of resources');
    });

    it('a report from before the cause, a boot failure of kind resources alone, still parses and renders as before', () => {
        const report = buildReport({ req, state: 'could_not_boot', verdictState: 'could_not_boot', probes: [], steps: [], uncovered: [], uncoveredDetail: [] });
        const older = { ...report, bootFailure: { failsOnBase: true, kind: 'resources' as const } };
        expect(RuntimeRunReportSchema.safeParse(older).success).toBe(true);
        expect(renderReportComment(older, {})).toContain('the machine ran out of resources');
    });

    it('keeps a valid suggestion id on its path and drops one the schema would refuse', () => {
        const probes = [
            { ...probe('GET /a', 'finding'), suggestionId: 'sugg_1' },
            { ...probe('GET /b', 'finding'), suggestionId: 'x'.repeat(200) },
        ];
        const report = buildReport({ req, state: 'regression' as any, probes, steps: [], uncovered: [] });
        expect(report.paths.map((p) => p.suggestionId)).toEqual(['sugg_1', undefined]);
        expect(RuntimeRunReportSchema.safeParse(report).success).toBe(true);
    });
});

describe('what a path exercised', () => {
    it('carries the spec label next to an unmapped entry point, and the strict schema takes it', () => {
        const probes = [{ ...probe('unmapped', 'not_reproduced'), probeId: 'health', exercised: 'GET /api/health' }];
        const report = buildReport({ req, state: 'partly_tested' as any, probes, steps: [], uncovered: ['POST /orders'] });
        expect(report.paths[0]).toMatchObject({ entryPoint: 'unmapped', exercised: 'GET /api/health' });
        expect(report.uncovered).toEqual([{ entryPoint: 'POST /orders', reason: 'no_probe' }]);
        expect(RuntimeRunReportSchema.safeParse(report).success).toBe(true);
        expect(RuntimeRunReportSchema.safeParse({ ...report, paths: [{ ...report.paths[0], exercised: 'x'.repeat(257) }] }).success).toBe(false);
    });
});

describe('entryPointsWithRoutes', () => {
    const { entryPointsWithRoutes } = jest.requireActual('./report');
    it('replaces an unmapped file by the routes the agent reached it through', () => {
        expect(
            entryPointsWithRoutes(
                ['GET /a', 'unmapped:pkg/api/health.go', 'unmapped:pkg/cli.go'],
                [
                    { entryPoint: 'GET /api/health', via: 'pkg/api/health.go' },
                    { entryPoint: 'HEAD /api/health', via: 'pkg/api/health.go' },
                    { entryPoint: 'GET /api/health', via: 'pkg/api/health.go' },
                    { entryPoint: 'GET /a' },
                ],
            ),
        ).toEqual(['GET /a', 'GET /api/health', 'HEAD /api/health', 'unmapped:pkg/cli.go']);
    });

    it('covers every file one request reaches', () => {
        expect(entryPointsWithRoutes(['unmapped:a.ts', 'unmapped:b.ts', 'unmapped:c.ts'], [{ entryPoint: 'GET /x', via: 'a.ts', alsoVia: ['b.ts'] }])).toEqual(['GET /x', 'unmapped:c.ts']);
    });

    it('a route reaching a file keeps `via` on the report path', () => {
        const report = buildReport({
            req: { requestedAt: '2026-11-06T18:00:00.000Z', headSha: 'a'.repeat(40), trigger: 'pull_request' },
            state: 'regression' as any,
            probes: [{ ...probe('GET /api/health', 'finding'), via: 'pkg/api/health.go' }],
            steps: [],
            uncovered: [],
        });
        expect(report.paths[0].via).toBe('pkg/api/health.go');
        expect(RuntimeRunReportSchema.safeParse(report).success).toBe(true);
    });
});

describe('why the planner left an entry point with no probe', () => {
    const plan = (over: Partial<Parameters<typeof noProbeCauseOf>[0]> = {}) => ({ probes: [], rejected: [], cannotProve: [], explored: 0, ...over });
    const file = 'unmapped:functions/order/src/api/utils/bag.ts';

    // Behavior: a Run partly tested for "no_probe" says whether the planner explored, declined or never planned.
    it('says the planner explored the base machine and submitted no probe for it', () => {
        expect(noProbeCauseOf(plan({ explored: 4 }), file)).toBe('explored_no_probe');
    });

    it('says the planner submitted a plan with no probe and did not explore', () => {
        expect(noProbeCauseOf(plan(), file)).toBe('no_probe_submitted');
    });

    it('says the planner listed it as something no request reaches, even after exploring', () => {
        expect(noProbeCauseOf(plan({ explored: 2, cannotProve: ['functions/order/src/api/utils/bag.ts: only a job calls it'] }), file)).toBe('planner_declined');
        expect(noProbeCauseOf(plan({ cannotProve: ['functions/order/src/: only a job calls it'] }), file)).toBe('planner_declined');
    });

    it('gives no cause once the plan has a probe, so a declined file beside a probed route never reads as planner_declined (the neutral outcome needs a plan with no probe)', () => {
        expect(noProbeCauseOf(plan({ probes: [{}], cannotProve: ['db/migrations/002_roles.sql: a migration no request runs'] }), 'unmapped:db/migrations/002_roles.sql')).toBeUndefined();
    });

    it('says the planner never produced a valid plan', () => {
        expect(noProbeCauseOf(plan({ rejected: [{ reason: 'plan: the agent submitted no valid plan (the token budget ran out)' }] }), file)).toBe('plan_failed');
    });

    it('is carried on the no_probe entry only, in the report the schema accepts', () => {
        const rows = uncoveredOf([probe('GET /a', 'inconclusive')], ['GET /a', file], false, (ep) => (ep === file ? 'explored_no_probe' : undefined));
        expect(rows).toEqual([{ entryPoint: 'GET /a', reason: 'inconclusive' }, { entryPoint: file, reason: 'no_probe', noProbeCause: 'explored_no_probe' }]);
        const report = buildReport({ req: { requestedAt: '2026-11-06T18:00:00.000Z', headSha: 'a'.repeat(40), trigger: 'pull_request' }, state: 'partly_tested' as any, probes: [], steps: [], uncovered: [file], uncoveredDetail: rows });
        expect(RuntimeRunReportSchema.safeParse(report).success).toBe(true);
    });
});

describe('a page served on a service port the recipe does not expose', () => {
    const file = 'unmapped:src/views/Card.vue';
    const target = { service: 'dashboard', port: 8080 };
    const plan = (unreachable: Array<{ entryPoint: string; service: string; port: number }>) => ({ probes: [], rejected: [], cannotProve: ['src/views/Card.vue: planner prose that must not travel'], explored: 1, unreachable });
    const world = { booted: ['app', 'dashboard', 'postgres'], exposed: [{ service: 'app', port: 4400 }, { service: 'postgres', port: 5432 }] };

    it('keeps only the pair the booted services and the recipe back up', () => {
        expect(unreachableTargetOf(plan([{ entryPoint: file, ...target }]), file, world)).toEqual(target);
        expect(unreachableTargetOf(plan([{ entryPoint: file, service: 'ghost', port: 8080 }]), file, world)).toBeUndefined();
        expect(unreachableTargetOf(plan([{ entryPoint: file, service: 'app', port: 4400 }]), file, world)).toBeUndefined();
        expect(unreachableTargetOf(plan([{ entryPoint: 'unmapped:other.vue', ...target }]), file, world)).toBeUndefined();
        expect(unreachableTargetOf({ ...plan([]), unreachable: undefined }, file, world)).toBeUndefined();
    });

    it('turns a declined entry point into target_not_exposed with the pair, and no planner text', () => {
        const rows = uncoveredOf([], [file], false, () => 'planner_declined', () => target);
        expect(rows).toEqual([{ entryPoint: file, reason: 'no_probe', noProbeCause: 'target_not_exposed', unreachableTarget: target }]);
        expect(JSON.stringify(rows)).not.toContain('prose');
        const report = buildReport({ req: { requestedAt: '2026-11-06T18:00:00.000Z', headSha: 'a'.repeat(40), trigger: 'pull_request' }, state: 'partly_tested' as any, probes: [], steps: [], uncovered: [file], uncoveredDetail: rows });
        expect(RuntimeRunReportSchema.safeParse(report).success).toBe(true);
    });

    it('leaves another cause as it was when there is no pair, and never puts a pair on another reason', () => {
        expect(uncoveredOf([], [file], false, () => 'planner_declined', () => undefined)).toEqual([{ entryPoint: file, reason: 'no_probe', noProbeCause: 'planner_declined' }]);
        expect(uncoveredOf([], [file], true, () => 'planner_declined', () => target)).toEqual([{ entryPoint: file, reason: 'not_reached' }]);
        expect(uncoveredOf([], [file], false, () => 'explored_no_probe', () => target)).toEqual([{ entryPoint: file, reason: 'no_probe', noProbeCause: 'explored_no_probe' }]);
    });

    it('the report schema refuses a service name that is not a plain identifier, a port out of range and extra fields', () => {
        const base = { requestedAt: '2026-11-06T18:00:00.000Z', headSha: 'a'.repeat(40), trigger: 'pull_request' } as any;
        for (const bad of [{ service: 'a b', port: 8080 }, { service: 'dashboard', port: 0 }, { service: 'dashboard', port: 65_536 }, { ...target, text: 'x' }]) {
            const rows = [{ entryPoint: file, reason: 'no_probe', noProbeCause: 'target_not_exposed', unreachableTarget: bad }] as any;
            const report = buildReport({ req: base, state: 'partly_tested' as any, probes: [], steps: [], uncovered: [file], uncoveredDetail: rows });
            expect(RuntimeRunReportSchema.safeParse(report).success).toBe(false);
        }
    });
});

describe('buildReport cold start', () => {
    const req = { requestedAt: '2026-11-06T18:00:00.000Z', headSha: 'a'.repeat(40), trigger: 'pull_request' as const };

    it('carries the cold first rounds the gate set aside on a probe into its report path, and into the comment', () => {
        const probes = [{ ...probe('GET /a', 'not_reproduced'), coldStart: [{ side: 'pr', round: 1 }] }, probe('GET /b', 'not_reproduced')];
        const report = buildReport({ req, state: 'no_regressions' as any, verdictState: 'no_regressions', probes, steps: [], uncovered: [] });
        expect(report.paths[0].coldStart).toEqual([{ side: 'pr', round: 1 }]);
        expect(report.paths[1].coldStart).toBeUndefined();
        expect(RuntimeRunReportSchema.safeParse(report).success).toBe(true);
        expect(renderReportComment(report, {})).toContain('hit a cold app on this PR and was ignored');
    });
});

describe('the planner intent in the report', () => {
    const args = { req: { requestedAt: '2026-11-06T18:00:00.000Z', headSha: 'a'.repeat(40), trigger: 'pull_request' as const }, state: 'no_regressions' as any, probes: [], steps: [], uncovered: [] };

    it('is carried from the plan block into the report, valid against the schema', () => {
        const report = buildReport({ ...args, changeIntent: 'changes the login section copy in the dashboard' });
        expect(report.changeIntent).toBe('changes the login section copy in the dashboard');
        expect(RuntimeRunReportSchema.safeParse(report).success).toBe(true);
    });

    it('is absent when the plan had none', () => {
        expect('changeIntent' in buildReport(args)).toBe(false);
    });
});

// Behavior: a claim is "not tested" only where the gate set the probe aside for the app's 401/403; where main served
// the request the PR's 401/403 is a regression, and the comment never says both.
describe('claims the app refused with 401/403 in the report', () => {
    const req = { requestedAt: '2026-11-06T18:00:00.000Z', headSha: 'a'.repeat(40), trigger: 'pull_request' as const };
    const claim = { probeId: 'intent-1', quote: 'Each thing lists its `total`.', source: 'description', assertions: 2, held: 0, inconclusive: 2, authBlocked: 2, rounds: 3, failures: [] };
    const intentProbe = (verdict: any, reason: string, extra: object = {}) => ({ ...probe('GET /things', verdict), probeId: 'intent-1', source: 'intent', reason, statedIntents: [claim], ...extra });
    const build = (p: any, state: any) => buildReport({ req, state, verdictState: state, probes: [p], steps: [], uncovered: [], intentChecks: { state: 'checked' } } as any);

    it('counts them as not tested when the gate set the probe aside for the refusal', () => {
        const report = build(intentProbe('inconclusive', INTENT_AUTH_REFUSED), 'partly_tested');
        expect(report.intent).toMatchObject({ assertions: 0, held: 0, authBlocked: 2 });
        expect(RuntimeRunReportSchema.safeParse(report).success).toBe(true);
        expect(renderReportComment(report, {})).toContain('2 claims not tested');
    });

    it('never counts them as not tested beside the regression main served', () => {
        const regression = intentProbe('finding', 'the PR answered 401 where main answered 200', { findingKind: 'behavior_change' });
        const report = build(regression, 'regression');
        expect(report.intent?.authBlocked).toBeUndefined();
        const parsed = RuntimeRunReportSchema.safeParse(report);
        expect(parsed.success ? 'ok' : JSON.stringify(parsed.error.issues.map((i) => [i.path.join('.'), i.message]))).toBe('ok');
        const body = renderReportComment(report, {});
        expect(body).not.toContain('not tested: the app');
        expect(body).not.toContain('promise no new behavior');
    });
});

// Behavior: a browser probe the cell could not play says why in the report (a closed category the cell named), never "inconclusive" alone.
describe('a browser probe that could not play', () => {
    const lost = (entryPoint: string, browserRefusal?: string, verdict = 'inconclusive') => ({ ...probe(entryPoint, verdict), ...(browserRefusal ? { browserRefusal } : {}) });
    const req = { requestedAt: '2026-11-06T18:00:00.000Z', headSha: 'a'.repeat(40), trigger: 'pull_request' as const };
    const reportOf = (probes: any[], entryPoints: string[]) => {
        const outcome = decideRunVerdict({ entryPoints, probes });
        const built = buildReport({ req, state: outcome.verdictState, verdictState: outcome.verdictState, probes, steps: [], uncovered: outcome.uncoveredEntryPoints });
        return { ...built, uncovered: uncoveredOf(probes, entryPoints) };
    };

    it('names the category on the uncovered entry point, only when the probe was inconclusive', () => {
        expect(uncoveredOf([lost('GET /orders', 'foreign_host')], ['GET /orders'])).toEqual([{ entryPoint: 'GET /orders', reason: 'inconclusive', inconclusiveCause: 'browser_not_played', browserRefusal: 'foreign_host' }]);
        expect(uncoveredOf([lost('GET /orders')], ['GET /orders'])).toEqual([{ entryPoint: 'GET /orders', reason: 'inconclusive' }]);
        // A category on a probe that settled otherwise says nothing: the verdict is not inconclusive.
        expect(uncoveredOf([lost('GET /orders', 'foreign_host', 'unverified')], ['GET /orders'])).toEqual([{ entryPoint: 'GET /orders', reason: 'unverified' }]);
    });

    it.each(BROWSER_REFUSALS)('says %s in words with what to do, in the comment and the check, and validates against the schema', (category) => {
        const report = reportOf([lost('GET /orders', category)], ['GET /orders']);
        expect(RuntimeRunReportSchema.safeParse(report).success).toBe(true);
        const comment = renderReportComment(report, {});
        expect(comment).toContain(BROWSER_REFUSAL_WORDS[category].what);
        expect(comment).toContain(BROWSER_REFUSAL_WORDS[category].fix);
        expect(comment).not.toContain('could not establish a reliable comparison');
        expect(renderCheckOutput(report, {}).summary).toContain(BROWSER_REFUSAL_WORDS[category].count);
    });

    it('says the plain sentences a developer needs for the common causes', () => {
        const say = (category: string) => renderReportComment(reportOf([lost('GET /orders', category)], ['GET /orders']), {});
        expect(say('foreign_host')).toContain('The page called a service that is not part of this environment');
        expect(say('service_https')).toContain('The page needs https');
        expect(say('runner_unavailable')).toContain('The browser runner was unavailable on the host');
        expect(say('login_redirect')).toContain('redirected the page to a login route');
    });

    it('groups entry points that share a cause and keeps different causes apart', () => {
        const report = reportOf([lost('GET /a', 'foreign_host'), lost('GET /b', 'foreign_host'), lost('GET /c', 'redirect')], ['GET /a', 'GET /b', 'GET /c']);
        const comment = renderReportComment(report, {});
        expect(comment).toContain('`GET /a` and `GET /b`');
        expect(comment).toContain(BROWSER_REFUSAL_WORDS.redirect.what);
    });

    it('never carries a URL: the report has the category only', () => {
        const report = reportOf([lost('GET /orders', 'foreign_host')], ['GET /orders']);
        expect(JSON.stringify(report.uncovered)).not.toMatch(/https?:/);
    });
});

// A PR that changes only files of a compose service the setup switched off (a profile) used to get no probe and no reason.
describe('attributeToNotBootedServices', () => {
    const services = [
        { name: 'api', sourceRoots: ['apps/api'] },
        { name: 'web', sourceRoots: ['apps/web'] },
    ];
    const uncovered = [
        { entryPoint: 'unmapped:apps/web/x.tsx', reason: 'no_probe' as const, noProbeCause: 'planner_declined' as const },
        { entryPoint: 'unmapped:apps/api/y.ts', reason: 'no_probe' as const },
        { entryPoint: 'unmapped:README.md', reason: 'no_probe' as const },
        { entryPoint: 'GET /apps/web', reason: 'no_probe' as const },
    ];

    it('names the service that did not boot, only for its own files, and the report and comment say it', () => {
        const out = attributeToNotBootedServices(uncovered, services, ['api']);
        expect(out[0]).toEqual({ entryPoint: 'unmapped:apps/web/x.tsx', reason: 'no_probe', noProbeCause: 'service_not_booted', notBootedService: 'web' });
        expect(out.slice(1)).toEqual(uncovered.slice(1));
        const report = buildReport({ req: { requestedAt: '2026-11-06T18:00:00.000Z', headSha: 'a'.repeat(40), trigger: 'pull_request' }, state: 'partly_tested', verdictState: 'partly_tested', probes: [], steps: [], uncovered: ['unmapped:apps/web/x.tsx'], uncoveredDetail: out.slice(0, 1) } as any);
        expect(RuntimeRunReportSchema.safeParse(report).success).toBe(true);
        const comment = renderReportComment(report, {});
        expect(comment).toContain('belongs to the `web` service, which this environment does not boot');
        expect(comment).toContain('Turn it on in the setup file (the compose profile that switches it off) to test it.');
    });

    it('makes no claim when the service booted, and none without the setup services (an older record)', () => {
        expect(attributeToNotBootedServices(uncovered, services, ['api', 'web'])).toEqual(uncovered);
        expect(attributeToNotBootedServices(uncovered, undefined, [])).toEqual(uncovered);
    });
});

describe('the planner\'s declined cause in uncoveredOf', () => {
    const file = 'unmapped:src/jobs/sync.ts';
    const causes = (cause: any) => (_entryPoint: string) => cause as any;

    it('carries the cause only with planner_declined', () => {
        const [row] = uncoveredOf([], [file], false, () => 'planner_declined', undefined, undefined, undefined, causes('needs_login'));
        expect(row).toMatchObject({ noProbeCause: 'planner_declined', declinedCause: 'needs_login' });
        expect(RuntimeRunReportSchema.shape.uncovered.safeParse([row]).success).toBe(true);
        const [other] = uncoveredOf([], [file], false, () => 'plan_failed', undefined, undefined, undefined, causes('needs_login'));
        expect(other).not.toHaveProperty('declinedCause');
        const [none] = uncoveredOf([], [file], false, () => 'planner_declined', undefined, undefined, undefined, causes(undefined));
        expect(none).not.toHaveProperty('declinedCause');
    });

    it('drops it when a not booted service becomes the cause', () => {
        const rows = uncoveredOf([], [file], false, () => 'planner_declined', undefined, undefined, undefined, causes('other'));
        const out = attributeToNotBootedServices(rows, [{ name: 'worker', sourceRoots: ['src/jobs'] } as any], []);
        expect(out[0]).toMatchObject({ noProbeCause: 'service_not_booted' });
        expect(out[0]).not.toHaveProperty('declinedCause');
    });
});

describe('test accounts the machines could not receive', () => {
    const built = (undeliveredAccounts?: string[]) =>
        buildReport({ req: { requestedAt: '2026-11-06T18:00:00.000Z', headSha: 'a'.repeat(40), trigger: 'pull_request' }, state: 'partly_tested', verdictState: 'partly_tested', probes: [], steps: [], uncovered: ['GET /a'], ...(undeliveredAccounts ? { undeliveredAccounts } : {}) } as any);
    it('are named in the report, which stays valid', () => {
        expect(built(['admin']).undeliveredAccounts).toEqual(['admin']);
        expect(RuntimeRunReportSchema.safeParse(built(['admin'])).success).toBe(true);
        // One name the schema refuses would lose the whole report.
        expect(RuntimeRunReportSchema.safeParse(built(['Not a name', 'admin'])).success).toBe(true);
        expect(built([])).not.toHaveProperty('undeliveredAccounts');
        expect(built()).not.toHaveProperty('undeliveredAccounts');
    });
});

describe('ownEntryPoints', () => {
    const others = [{ path: 'apps/owner/a.ts', environment: 'owner' }];

    it('leaves out a file of another environment no check names', () => {
        expect(ownEntryPoints(['GET /tables', 'unmapped:apps/owner/a.ts'], new Set(['GET /tables']), others)).toEqual({ own: ['GET /tables'], ofOthers: others });
    });

    it('keeps the one a check of this Run names, whatever became of the check', () => {
        expect(ownEntryPoints(['GET /tables', 'unmapped:apps/owner/a.ts'], new Set(['unmapped:apps/owner/a.ts']), others)).toEqual({ own: ['GET /tables', 'unmapped:apps/owner/a.ts'], ofOthers: [] });
    });

    it('keeps every file when nothing else is left', () => {
        expect(ownEntryPoints(['unmapped:apps/owner/a.ts'], new Set(), others)).toEqual({ own: ['unmapped:apps/owner/a.ts'], ofOthers: [] });
    });

    it("names another environment's untested lockfile with its files, once, and leaves out this one's", () => {
        const lock = { path: 'apps/owner/bun.lock', environment: 'owner' };
        const entries = ['GET /tables', 'unmapped:apps/owner/a.ts', 'unmapped:apps/owner/bun.lock'];
        expect(ownEntryPoints(entries, new Set(), [...others, lock], ['apps/owner/bun.lock', 'apps/waiter/bun.lock'])).toEqual({ own: ['GET /tables'], ofOthers: [...others, lock] });
        expect(ownEntryPoints(['GET /tables'], new Set(), [lock], ['apps/owner/bun.lock'])).toEqual({ own: ['GET /tables'], ofOthers: [lock] });
    });

    it('leaves no lockfile to another environment when every file stays', () => {
        expect(ownEntryPoints(['unmapped:apps/owner/a.ts'], new Set(), others, ['apps/owner/a.ts'])).toEqual({ own: ['unmapped:apps/owner/a.ts'], ofOthers: [] });
    });

    it('keeps everything when the request names no other environment', () => {
        expect(ownEntryPoints(['unmapped:x.ts'], new Set(), undefined)).toEqual({ own: ['unmapped:x.ts'], ofOthers: [] });
    });
});
