import type { AgentRunner } from '@libs/agent-harness/domain/contracts/agent.contract';
import type { RunPlanRequest } from '@libs/runtime/contracts/run-plan';

import { ENVIRONMENT_NOTES_PATH } from './environment-notes';
import { changedLinesByFile } from './file-window';
import { entriesReaching, ImportGraphCache } from './import-graph/reach';
import type { RepoReader } from './repo-reader';
import { RUN_FILE_TEXTS_LIMITS, RunFileTexts, type RunTextsScope } from './run-file-texts';
import { planTests } from './test-planner.agent';

// A repository where one changed service reaches a Nest controller and another changed file reaches nothing: with a
// small read budget the walk stops on "reads", with a large one it reads the whole tree ("exhausted").
const REPO: Record<string, string> = {
    'src/orders/orders.service.ts': 'export function total() {\n  return 1;\n}\n',
    'src/orders/orders.controller.ts':
        "import { total } from './orders.service';\n@Controller('orders')\nexport class OrdersController {\n  @Get(':id')\n  one() { return total(); }\n}\n",
    'src/lonely/lonely.ts': 'export const lonely = 2;\n',
    ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`src/filler/f${i}.ts`, `export const f${i} = ${i};\n`])),
};

// The route sits farther from the changed file than a 4-read budget reaches: the first walk stops on "reads" with no
// route, and a walk that starts from what it read finds it by reading new files.
const FAR: Record<string, string> = {
    'src/a/lonely.ts': 'export function total() {\n  return 1;\n}\n',
    ...Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`src/a/f${i}.ts`, `export const f${i} = ${i};\n`])),
    'src/zz/deep/controller.ts': "import { total } from '../../a/lonely';\n@Controller('orders')\nexport class C {\n  @Get(':id')\n  one() { return total(); }\n}\n",
};

type Counted = RepoReader & { reads: string[]; lists: number };
const readerOf = (files: Record<string, string>, onRead?: (path: string) => void): Counted => {
    const reader: Counted = {
        reads: [],
        lists: 0,
        list: async (dir) => {
            reader.lists++;
            const prefix = dir ? `${dir}/` : '';
            const out = new Set<string>();
            for (const f of Object.keys(files)) {
                if (!f.startsWith(prefix)) continue;
                const rest = f.slice(prefix.length);
                out.add(rest.includes('/') ? `${rest.split('/')[0]}/` : rest);
            }
            return [...out].sort();
        },
        read: async (path) => {
            reader.reads.push(path);
            onRead?.(path);
            return files[path] ?? null;
        },
    };
    return reader;
};

/** Reads other than the environment notes, which every round reads for its prompt whatever the finder does. */
const finderReads = (r: Counted) => r.reads.filter((p) => p !== ENVIRONMENT_NOTES_PATH);

/** A runner that records the prompt and submits nothing: the finder's answer is all these cases look at. */
const recordingRunner = () => {
    const prompts: string[] = [];
    const runner = {
        run: async (_spec: unknown, input: { prompt: string }) => {
            prompts.push(input.prompt);
            return { status: 'ok', steps: [], trace: [], usage: { inputTokens: 0, outputTokens: 0 } };
        },
    } as unknown as AgentRunner;
    return { runner, prompts };
};

const RUN_A = '11111111-1111-4111-8111-111111111111';
const RUN_B = '22222222-2222-4222-8222-222222222222';
const HEAD_SHA = 'f'.repeat(40);

const request = (round: number, runId = RUN_A): RunPlanRequest => ({
    runId,
    round,
    entryPoints: [
        { id: 'unmapped:src/orders/orders.service.ts', kind: 'unmapped' },
        { id: 'unmapped:src/lonely/lonely.ts', kind: 'unmapped' },
    ],
    changedPaths: ['src/orders/orders.service.ts', 'src/lonely/lonely.ts'],
    diff: '--- src/orders/orders.service.ts\n@@ -2 +2 @@\n-  return 0;\n+  return 1;\n--- src/lonely/lonely.ts\n@@ -1 +1 @@\n-export const lonely = 1;\n+export const lonely = 2;',
    targets: [{ service: 'api', port: 3000, kind: 'http' }],
    execLeft: 5,
    observations: [],
});
const farRequest = (round: number, runId = RUN_A): RunPlanRequest => ({
    ...request(round, runId),
    entryPoints: [{ id: 'unmapped:src/a/lonely.ts', kind: 'unmapped' }],
    changedPaths: ['src/a/lonely.ts'],
    diff: '--- src/a/lonely.ts\n@@ -2 +2 @@\n-  return 0;\n+  return 1;',
});

let shaSeq = 0;
/** A fresh base per case, so the import graph's process-wide commit cache never carries one case into another. */
const freshSha = () => (++shaSeq + 0x5000).toString(16).padStart(40, '0');

const plan = (opts: { round: number; base: Counted; head: Counted; baseSha: string; memo?: RunFileTexts; org?: string; runId?: string; req?: RunPlanRequest; reads?: number }) => {
    const { runner, prompts } = recordingRunner();
    const req = opts.req ?? request(opts.round);
    return planTests(
        { runner, base: opts.base, head: opts.head },
        {
            runId: opts.runId ?? req.runId,
            organizationId: opts.org ?? 'org-a',
            repositoryName: 'shop',
            baseSha: opts.baseSha,
            request: req,
            importGraph: { reads: opts.reads ?? 4 },
            ...(opts.memo ? { fileTexts: { memo: opts.memo, headSha: HEAD_SHA } } : {}),
        },
    ).then((r) => ({ ...r, prompt: prompts[0] }));
};
const routesLine = (prompt: string) => prompt.split('\n').find((l) => l.includes('routesReaching'));

/**
 * The path origin/main took for every round: the entry finder on the process-wide commit cache keyed by repository
 * and base (here an injected cache shared across the rounds), with no file text kept.
 */
const mainRound = (files: Record<string, string>, req: RunPlanRequest, cache: ImportGraphCache, baseSha: string, reads: number) => {
    const lines = changedLinesByFile(req.diff);
    const unmapped = req.entryPoints.map((e) => e.id.slice('unmapped:'.length));
    return entriesReaching({ base: readerOf(files), head: readerOf(files), cacheKey: `shop@${baseSha}`, cache, budget: { reads } }, req.changedPaths, unmapped, (p) => lines.get(p)?.head ?? []);
};

/** The path planTests takes now: the process-wide cache under the org's key, and the Run's texts. */
const newRound = (files: Record<string, string>, req: RunPlanRequest, memo: RunFileTexts, baseSha: string, reads: number) => {
    const lines = changedLinesByFile(req.diff);
    const unmapped = req.entryPoints.map((e) => e.id.slice('unmapped:'.length));
    const texts = memo.textsFor({ organizationId: 'org-a', runId: req.runId, repositoryName: 'shop', baseSha, headSha: HEAD_SHA });
    return entriesReaching({ base: readerOf(files), head: readerOf(files), cacheKey: `org-a/shop@${baseSha}`, texts, budget: { reads } }, req.changedPaths, unmapped, (p) => lines.get(p)?.head ?? []);
};

describe('the entry finder across the rounds of a plan and the Runs of an organization', () => {
    it('runs the finder again in round 1 when round 0 ran out of finder time on an exhausted walk, and finds the candidate', async () => {
        const memo = new RunFileTexts();
        const baseSha = freshSha();
        const realNow = Date.now.bind(Date);
        let skew = 0;
        const clock = jest.spyOn(Date, 'now').mockImplementation(() => realNow() + skew);
        try {
            // `.firebaserc` is read right after the walk, before the finder: past it the finder's 15 s clock has run out.
            const slow = readerOf(REPO, (p) => p === '.firebaserc' && (skew += 20_000));
            const r0 = await plan({ round: 0, base: slow, head: readerOf(REPO), baseSha, memo, reads: 100 });
            expect(r0.finder.graph?.stopped).toBe('exhausted');
            expect(r0.finder.candidates).toBe(0);
        } finally {
            clock.mockRestore();
        }
        const r1 = await plan({ round: 1, base: readerOf(REPO), head: readerOf(REPO), baseSha, memo, req: request(1), reads: 100 });
        expect(r1.finder.candidates).toBeGreaterThan(0);
        expect(r1.prompt).toContain('GET /orders/:id');
    });

    it("starts a later Run of the same organization on the same base from the earlier Run's graph; another organization starts cold", async () => {
        const baseSha = freshSha();
        const r1 = await plan({ round: 0, base: readerOf(FAR), head: readerOf(FAR), baseSha, memo: new RunFileTexts(), req: farRequest(0) });
        expect(r1.finder.graph).toMatchObject({ stopped: 'reads', reads: 4 });
        expect(r1.finder.filesWithRoutes).toBe(0);

        // Run 2, same org and base: its own 4 reads go past what Run 1 read, and reach the controller.
        const run2 = { base: readerOf(FAR), head: readerOf(FAR) };
        const r2 = await plan({ round: 0, ...run2, baseSha, memo: new RunFileTexts(), runId: RUN_B, req: farRequest(0, RUN_B) });
        expect(r2.finder.filesWithRoutes).toBe(1);
        expect(r2.finder.graph!.reads).toBeLessThanOrEqual(4);
        // The graph lists nothing again: these are the change brief's (the root and the changed file's directories).
        expect(run2.base.lists).toBe(3);

        // Another org, same repository name and base: nothing of org-a's graph, its own tree and its own 4 reads.
        const orgB = { base: readerOf(FAR), head: readerOf(FAR) };
        const b = await plan({ round: 0, ...orgB, baseSha, memo: new RunFileTexts(), org: 'org-b', runId: RUN_B, req: farRequest(0, RUN_B) });
        expect(orgB.base.lists).toBeGreaterThan(0);
        expect(b.finder.graph).toMatchObject({ stopped: 'reads', reads: 4 });
        expect(b.finder.filesWithRoutes).toBe(0);
    });

    it("never drops a route or a candidate origin/main's path shows, round by round", async () => {
        for (const [files, req, reads] of [
            [FAR, farRequest, 4],
            [REPO, request, 4],
            [REPO, request, 100],
        ] as const) {
            const baseSha = freshSha();
            const memo = new RunFileTexts();
            const mainCache = new ImportGraphCache();
            const mainSha = freshSha();
            for (const round of [0, 1, 2]) {
                const now = await newRound(files, req(round), memo, baseSha, reads);
                const old = await mainRound(files, req(round), mainCache, mainSha, reads);
                for (const [t, routes] of Object.entries(old.routes)) {
                    const shown = new Set((now.routes[t] ?? []).map((r) => `${r.route}@${r.file}`));
                    for (const r of routes) expect(shown).toContain(`${r.route}@${r.file}`);
                }
                for (const [t, entries] of Object.entries(old.entries)) {
                    const shown = new Set((now.entries[t] ?? []).map((e) => `${e.route}@${e.file}:${e.calls}`));
                    for (const e of entries) expect(shown).toContain(`${e.route}@${e.file}:${e.calls}`);
                }
            }
        }
    });

    it('round 1 finds the route round 0 missed on its read budget, and reads no file round 0 read', async () => {
        const memo = new RunFileTexts();
        const baseSha = freshSha();
        const r0io = { base: readerOf(FAR), head: readerOf(FAR) };
        const r0 = await plan({ round: 0, ...r0io, baseSha, memo, req: farRequest(0) });
        expect(r0.finder.graph).toMatchObject({ stopped: 'reads', reads: 4 });
        expect(r0.finder.filesWithRoutes).toBe(0);

        const r1io = { base: readerOf(FAR), head: readerOf(FAR) };
        const r1 = await plan({ round: 1, ...r1io, baseSha, memo, req: farRequest(1) });
        expect(r1.finder.graph?.stopped).toBe('routes');
        expect(r1.finder.filesWithRoutes).toBe(1);
        expect(routesLine(r1.prompt)).toContain('src/zz/deep/controller.ts');
        // Nothing round 0 read is read again: not the tree, not the changed file at the head, not a base file.
        expect(r1io.base.lists).toBe(0);
        expect(r1io.head.reads).toEqual([]);
        expect(finderReads(r1io.base).filter((p) => finderReads(r0io.base).includes(p))).toEqual([]);
        expect(finderReads(r1io.base).length).toBeGreaterThan(0);
    });

    it('a capped walk goes on in rounds 1 and 2 with no re-read, and never shows fewer routes than round 0', async () => {
        const memo = new RunFileTexts();
        const baseSha = freshSha();
        const seen = new Set<string>();
        let first: Awaited<ReturnType<typeof plan>> | undefined;
        for (const round of [0, 1, 2]) {
            const io = { base: readerOf(REPO), head: readerOf(REPO) };
            const r = await plan({ round, ...io, baseSha, memo, req: request(round) });
            first ??= r;
            if (round > 0) {
                expect(io.base.lists).toBe(0);
                expect(io.head.reads).toEqual([]);
                expect(finderReads(io.base).filter((p) => seen.has(p))).toEqual([]);
                expect(r.finder.filesWithRoutes).toBeGreaterThanOrEqual(first.finder.filesWithRoutes);
            }
            finderReads(io.base).forEach((p) => seen.add(p));
        }
        expect(first!.finder).toMatchObject({ capHit: true, graph: { stopped: 'reads' } });
    });

    it("spends none of a round's reads or calls on a text the Run already read, even with the commit graph gone cold", async () => {
        const texts = new RunFileTexts().textsFor({ organizationId: 'org-a', runId: RUN_A, repositoryName: 'shop', baseSha: 'a'.repeat(40), headSha: HEAD_SHA });
        const target = ['src/a/lonely.ts'];
        const round = (reader: Counted, withTexts: boolean) =>
            // A fresh cache each round: the process-wide one evicted this commit (or the round landed on another process).
            entriesReaching({ base: reader, head: reader, cacheKey: 'org-a/shop@a', cache: new ImportGraphCache(), budget: { reads: 4 }, ...(withTexts ? { texts } : {}) }, target, target, () => [2]);

        const r0 = await round(readerOf(FAR), true);
        expect(r0.graph).toMatchObject({ stopped: 'reads', reads: 4 });
        expect(r0.routes).toEqual({});

        const io = readerOf(FAR);
        const r1 = await round(io, true);
        expect(Object.keys(r1.routes)).toEqual(target);
        // Only the files asked of the reader count: three new reads, and the calls are the tree's listings and those reads.
        expect(io.reads.sort()).toEqual(['src/a/f4.ts', 'src/a/f5.ts', 'src/zz/deep/controller.ts']);
        expect(r1.graph.reads).toBe(3);
        expect(r1.graph.calls).toBe(io.lists + io.reads.length);

        // Without the Run's texts the cold round spends its 4 reads on the same files again and finds nothing.
        const cold = await round(readerOf(FAR), false);
        expect(cold.routes).toEqual({});
    });
});

describe('RunFileTexts', () => {
    const scope = (runId: string, organizationId = 'org-a'): RunTextsScope => ({ organizationId, runId, repositoryName: 'shop', baseSha: 'a'.repeat(40), headSha: HEAD_SHA });

    it("never answers another Run, another organization or the other side with one Run's texts", () => {
        const memo = new RunFileTexts();
        memo.textsFor(scope('run-1')).base.keep('a.ts', 'base text');
        expect(memo.textsFor(scope('run-1')).base.get('a.ts')).toBe('base text');
        expect(memo.textsFor(scope('run-1')).head.get('a.ts')).toBeUndefined();
        expect(memo.textsFor(scope('run-2')).base.get('a.ts')).toBeUndefined();
        expect(memo.textsFor(scope('run-1', 'org-b')).base.get('a.ts')).toBeUndefined();
        expect(memo.textsFor({ ...scope('run-1'), headSha: 'e'.repeat(40) }).base.get('a.ts')).toBeUndefined();
    });

    it('keeps the texts of at most RUN_FILE_TEXTS_LIMITS.runs Runs, and drops only the finished Run of its own organization', () => {
        const memo = new RunFileTexts();
        for (let i = 0; i <= RUN_FILE_TEXTS_LIMITS.runs; i++) memo.textsFor(scope(`run-${i}`));
        expect(memo.size).toBe(RUN_FILE_TEXTS_LIMITS.runs);
        memo.textsFor(scope('run-1', 'org-b')).base.keep('a.ts', 'b');
        memo.textsFor(scope('run-1')).base.keep('a.ts', 'a');
        memo.dropRun('org-a', 'run-1');
        expect(memo.textsFor(scope('run-1', 'org-b')).base.get('a.ts')).toBe('b');
        expect(memo.textsFor(scope('run-1')).base.get('a.ts')).toBeUndefined();
    });

    it('keeps at most RUN_FILE_TEXTS_LIMITS.textBytes of text per Run; past it a read goes to the reader again', async () => {
        const big = 'x'.repeat(RUN_FILE_TEXTS_LIMITS.textBytes / 2 + 1);
        const memo = new RunFileTexts();
        const texts = memo.textsFor(scope('run-1'));
        texts.base.keep('a.ts', big);
        texts.head.keep('b.ts', big);
        expect(memo.textsFor(scope('run-1')).base.get('a.ts')).toBe(big);
        expect(memo.textsFor(scope('run-1')).head.get('b.ts')).toBeUndefined();
    });

    it('forgets texts older than a Run can live', () => {
        let now = 0;
        const memo = new RunFileTexts(() => now);
        memo.textsFor(scope('run-1')).base.keep('a.ts', 'a');
        now = RUN_FILE_TEXTS_LIMITS.ttlMs + 1;
        expect(memo.textsFor(scope('run-1')).base.get('a.ts')).toBeUndefined();
    });
});
