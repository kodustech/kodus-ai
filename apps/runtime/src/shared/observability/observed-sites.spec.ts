import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';

// observed(p) is the one allowlisted join of a promise whose failure another consumer handles
// (degrade.ts). This reviewed list names, for every call site, the promise's creation site and who
// handles its rejection. A new observed() call must be added here, with its reasoning, or this fails.

interface Site {
    file: string;
    arg: string;
    created: string;
    handledBy: string;
}

const SITES: Site[] = [
    { file: 'apps/runtime/src/worker/suite/suite-engine.ts', arg: 'job', created: 'queuedShard: retryOnHost starts diagnosis before the other shards finish', handledBy: 'the retry phase joins earlyRetries and cleanup awaits every outstanding job' },
    { file: 'apps/runtime/src/worker/run/run-orchestrator.ts', arg: 'base', created: 'bootBoth: the base side acquire promise handed to announceMainUp', handledBy: 'bootBoth rethrows a thrown acquire into the workflow' },
    { file: 'apps/runtime/src/worker/run/run-orchestrator.ts', arg: 'result', created: 'startEarlyPlan: deps.step("agent:plan:early")', handledBy: 'planProbes takes the result and sees its failure; dropEarlyPlan degrades it' },
    { file: 'apps/runtime/src/worker/run/run-orchestrator.ts', arg: 'firstBase', created: 'bootBoth: the base side acquire promise handed to baseAhead', handledBy: 'bootBoth rethrows a thrown acquire into the workflow' },
    { file: 'apps/runtime/src/worker/run/run-orchestrator.ts', arg: 'run.early.result', created: 'startEarlyPlan: deps.step("agent:plan:early")', handledBy: 'planProbes takes the result and sees its failure' },
    { file: 'apps/runtime/src/worker/run/run-orchestrator.ts', arg: 'intent', created: 'the probes phase: authorIntent(run, t, ...) started beside the replay', handledBy: 'the same phase awaits it before the intent probes; after a stopped replay the phase rethrows or reports what stopped it' },
    { file: 'apps/runtime/src/worker/run/run-orchestrator.ts', arg: 'started.result', created: 'stopSuiteStage: run.suite, set only by a workflow replayed from before Runs stopped starting suites', handledBy: 'the workflow joins the stage (a cancellation reaches it there)' },
    { file: 'apps/runtime/src/worker/run/run-orchestrator.ts', arg: 'started.result', created: 'settleSuiteStage: run.suite, set only by a workflow replayed from before Runs stopped starting suites', handledBy: 'settleSuiteStage: the workflow waits for a suite that outlives its Run; the stage step catches its own failures (stage_failed)' },
    { file: 'apps/runtime/src/worker/suite/suite-engine.ts', arg: 'turn', created: 'keepArtifacts: ctx.artifactChain.then(...) whose inner awaits are settled() (suite_artifacts)', handledBy: 'the shard that awaits the returned turn; its inner failures are already degrade-wrapped' },
];

const ROOT = join(__dirname, '../../../../..');
const SCAN = ['apps/runtime/src', 'libs/runtime', 'libs/runtime-publish'];

function files(dir: string, out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) files(p, out);
        else if (p.endsWith('.ts') && !p.endsWith('.spec.ts') && !p.endsWith('/degrade.ts')) out.push(p);
    }
    return out;
}

function found(): Array<{ file: string; arg: string }> {
    const hits: Array<{ file: string; arg: string }> = [];
    for (const dir of SCAN)
        for (const f of files(join(ROOT, dir))) {
            const text = readFileSync(f, 'utf8');
            for (const m of text.matchAll(/(?<![.\w])observed\(([^()]*)\)/g)) hits.push({ file: relative(ROOT, f), arg: m[1].trim() });
        }
    return hits;
}

describe('observed() call sites', () => {
    it('every call is in the reviewed list, and every listed site still exists', () => {
        const key = (s: { file: string; arg: string }) => `${s.file} :: ${s.arg}`;
        expect(found().map(key).sort()).toEqual(SITES.map(key).sort());
    });

    it('every listed site names its creation site and who handles the rejection', () => {
        for (const s of SITES) {
            expect(s.created.length).toBeGreaterThan(10);
            expect(s.handledBy.length).toBeGreaterThan(10);
        }
    });

    it('the creation sites named for each file exist in the source', () => {
        for (const s of SITES) {
            const fn = /^(\w+):/.exec(s.created)?.[1];
            if (fn) expect(readFileSync(join(ROOT, s.file), 'utf8')).toMatch(new RegExp(`(function|async function|private|^\\s+)\\s*${fn}\\b|${fn}\\(`, 'm'));
        }
    });
});
