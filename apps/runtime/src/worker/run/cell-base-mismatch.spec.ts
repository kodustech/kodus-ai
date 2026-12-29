import { type AcquireRequest, type Blocked, FakeEnvironmentRuntime } from '@libs/runtime/environment';

import { shopRunRequest } from '../../e2e/fixtures';
import { SCENARIOS } from '../../fake-cell/scenarios';
import { runRuntimeRun } from './run-orchestrator';
import { inMemoryRunDeps } from './testing';

// A Run's two sides get a host each, and each host reads the pool's cell base when it is made: a pool apply between them
// puts the base and the PR on different cells (another proxy, observer, drivers). Nothing they did is then comparable, so
// the Run says nothing of the PR: partly tested, no finding, every entry point inconclusive, never a regression.

const APT_SEGFAULT = 'compose up: exit 1\n#9 ERROR: process "/bin/sh -c apt-get install -y ca-certificates" did not complete successfully: exit code: 139';
// The shape the hub gives a PR claim its cell answered as failed (claim.service.ts): the cell it booted on, no held claim.
const prBlocked: Blocked = { status: 'blocked', blockers: [{ kind: 'toolchain', signature: 'compose_up', message: APT_SEGFAULT }], cellId: 'cell-pr' };
const OLD = 'kodus-cell-a37-aaaaaaaaaaaa-i111111111';
const NEW = 'kodus-cell-a37-bbbbbbbbbbbb-i111111111';

const seed = async (projection: any, req: ReturnType<typeof shopRunRequest>) =>
    projection.upsert(req.runId, { attempt: req.attempt, correlationId: req.correlationId, organizationId: req.organizationId, teamId: req.teamId, repositoryId: req.repository.id, repositoryName: req.repository.name, prNumber: req.pullRequest.number, headSha: req.pullRequest.headSha, baseSha: req.pullRequest.baseSha, environmentId: req.environment.environmentId, imageId: req.environment.imageId, state: 'queued', requestedAt: req.requestedAt });

/** Each side's claim lands on a host of the cell base given for it (undefined: a cell the fleet recorded no base for). */
function fixture(bases: { base?: string; pr?: string; cold?: string }, opts: { prBlocked?: boolean } = {}) {
    const env = new FakeEnvironmentRuntime(SCENARIOS, () => new Date());
    const acquire = env.acquire.bind(env);
    const asked: AcquireRequest[] = [];
    const h = inMemoryRunDeps({ env });
    // One cell (one host) per side, as a perRun pool gives them.
    const onHost = (cellId: string, base: string | undefined) => {
        if (base) h.claims.cellBases.set(cellId, { base, organizationId: shopRunRequest().organizationId });
    };
    const coldClaims: string[] = [];
    env.acquire = async (r) => {
        asked.push(r);
        if (r.ref.side === 'pr' && opts.prBlocked) {
            onHost('cell-pr', bases.pr);
            return prBlocked;
        }
        const claim = await acquire(r);
        if ('status' in claim) return claim;
        if (r.skipBake) coldClaims.push(claim.claimId);
        const side = r.skipBake ? 'cold' : r.ref.side === 'pr' ? 'pr' : 'base';
        onHost(`cell-${side}`, bases[side]);
        return { ...claim, cellId: `cell-${side}` };
    };
    const released: string[] = [];
    const release = env.release.bind(env);
    env.release = async (id) => {
        released.push(id);
        return release(id);
    };
    return { ...h, asked, coldClaims, released };
}

async function run(h: ReturnType<typeof fixture>) {
    const req = shopRunRequest();
    await seed(h.projection, req);
    const result = await runRuntimeRun(req, h.deps);
    return { req, result, projection: (await h.projection.get(req.runId))! };
}

describe('a Run whose two sides ran on different cell bases', () => {
    it('never publishes a PR boot failure as a regression: partly tested, no finding, no cold base asked', async () => {
        const h = fixture({ base: OLD, pr: NEW }, { prBlocked: true });
        const { result, projection } = await run(h);
        expect(result.state).toBe('partly_tested');
        expect(projection.findings ?? []).toEqual([]);
        expect(projection.reason).toMatch(/^the base and the PR ran on different cell versions .*: nothing was compared; run it again$/);
        expect(projection.uncovered!.length).toBeGreaterThan(0);
        expect(projection.uncovered!.every((u) => u.reason === 'inconclusive')).toBe(true);
        expect(h.asked.filter((r) => r.skipBake)).toHaveLength(0);
        expect(h.logged.some((l) => l.msg === 'run.boot.cell_base_mismatch' && l.baseCellBase === OLD && l.prCellBase === NEW)).toBe(true);
    });

    it('compares nothing when both sides booted: no probe is played, every entry point inconclusive', async () => {
        const h = fixture({ base: OLD, pr: NEW });
        const { result, projection } = await run(h);
        expect(result.state).toBe('partly_tested');
        expect(projection.findings ?? []).toEqual([]);
        expect(projection.probes ?? []).toEqual([]);
        expect(projection.uncovered!.every((u) => u.reason === 'inconclusive')).toBe(true);
        expect(await h.claims.forRun(projection.organizationId!, h.asked[0].runId!)).toEqual([]);
    });

    it('is not the PR\'s when the cold base that would confirm its boot failure ran on another cell base than the PR', async () => {
        const h = fixture({ base: NEW, pr: NEW, cold: OLD }, { prBlocked: true });
        const { result, projection } = await run(h);
        expect(result.state).toBe('partly_tested');
        expect(projection.findings ?? []).toEqual([]);
        expect(h.coldClaims).toHaveLength(1);
        expect(h.released).toContain(h.coldClaims[0]);
        expect(h.logged.some((l) => l.msg === 'run.cold_base.cell_base_mismatch')).toBe(true);
    });
});

describe('a Run whose sides ran on one cell base, or whose bases are not known', () => {
    it.each([
        ['one base on every side', { base: NEW, pr: NEW, cold: NEW }],
        ['no base recorded for the PR (a cell that is no fleet host)', { base: NEW, cold: NEW }],
        ['no base recorded anywhere', {}],
    ])('still publishes a PR that does not boot while the base does as a regression: %s', async (_label, bases) => {
        const h = fixture(bases, { prBlocked: true });
        const { result, projection } = await run(h);
        expect(result).toMatchObject({ state: 'regression', conclusion: 'failure' });
        expect(projection.findings![0]).toMatchObject({ entryPoint: 'boot', findingKind: 'pr_destabilizes_machine' });
    });
});
