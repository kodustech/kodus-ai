import { ConflictException, ForbiddenException, HttpException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { InMemoryRunTargetStore } from '@libs/runtime-publish/testing';

import { RUN_REPO_TOKENS_CALLS_MAX } from '@libs/runtime/run/run-repo-tokens';

import { RuntimeEnvironmentMembers } from '../application/environment-members.service';
import { RuntimeRunRequestBuilder } from '../application/run-request-builder.service';
import { RuntimeRunEnqueuer } from '../application/runtime-run-enqueuer.service';
import { RuntimeRunRepoTokensUseCase } from '../application/use-cases/run-repo-tokens.use-case';
import { signRunToken } from '../domain/run-token';
import type { SetupCallCounter } from '../domain/setup-calls';
import { BASE_SHA, clock, config, FakeOutbox, InMemoryEnvironmentRepositories, NOW, openSealed, ORG, REPO, run, SECRET, SHA, storeWith, TEAM } from './fixtures';

// A Run's download tokens live an hour from when it was requested; one that
// waited that long for room on a cell had its source ticket refused as expired
// and ended "could not boot" with nothing started (QA, kr-shop-billing #3/#4).
// The product mints new ones for the Run its token names, sealed for it.

const C = 'c'.repeat(40);
const ENV = { environmentId: 'env-1', organizationId: ORG, teamId: TEAM, repositoryId: REPO, repositoryName: 'acme/shop', state: 'active' as const };

class CountingCounter implements SetupCallCounter {
    readonly counts = new Map<string, number>();
    async take(key: string, max: number) {
        const n = this.counts.get(key) ?? 0;
        if (n >= max) return false;
        this.counts.set(key, n + 1);
        return true;
    }
}

const bearer = (r: ReturnType<typeof run>, patch: Record<string, unknown> = {}) =>
    `Bearer ${signRunToken({ runId: r.runId, attempt: r.attempt, organizationId: r.organizationId, teamId: r.teamId, repositoryId: r.repositoryId, prNumber: r.prNumber, exp: NOW.getTime() / 1000 + 3_600, ...patch } as any, SECRET)}`;

async function setup(opts: { state?: ReturnType<typeof run>['state']; workspace?: boolean; environment?: null } = {}) {
    const r = run({ state: opts.state ?? 'booting' });
    const rows = new InMemoryEnvironmentRepositories([{ environmentId: 'env-1', organizationId: ORG }]);
    const at = '2026-10-29T10:00:00.000Z';
    rows.rows.push(
        { environmentId: 'env-1', organizationId: ORG, repositoryId: REPO, repositoryName: 'acme/shop', fullName: 'acme/shop', role: 'primary', alias: 'shop', triggers: true, pairBranches: false, createdAt: at, updatedAt: at },
        { environmentId: 'env-1', organizationId: ORG, repositoryId: 'repo-billing', repositoryName: 'billing', fullName: 'acme/billing', role: 'member', alias: 'billing', triggers: true, pairBranches: false, createdAt: at, updatedAt: at },
    );
    const environments = { findByRepository: async () => null, get: async () => (opts.environment === null ? null : ENV) } as any;
    const issued: Array<{ repositoryId: string }> = [];
    const builder = new RuntimeRunRequestBuilder(
        {} as any,
        { issue: async (i: any) => (issued.push(i), `token-${i.repositoryId}-${issued.length}`) },
        { get: async () => null },
        config({ runTokenSecret: SECRET }),
        clock,
        new RuntimeEnvironmentMembers(environments, rows),
    );
    const targets = new InMemoryRunTargetStore();
    await targets.record({
        runId: r.runId,
        attempt: 1,
        organizationId: ORG,
        teamId: TEAM,
        repositoryId: REPO,
        repositoryName: 'acme/shop',
        platform: PlatformType.GITHUB,
        pullRequestNumber: r.prNumber,
        headSha: SHA,
        ...(opts.workspace
            ? {
                  workspace: [
                      { repositoryId: REPO, alias: 'shop', baseSha: BASE_SHA, headSha: SHA, source: 'pull_request' as const },
                      { repositoryId: 'repo-billing', alias: 'billing', baseSha: C, headSha: C, source: 'default_branch' as const, branch: 'main' },
                  ],
              }
            : {}),
    });
    const enqueuer = new RuntimeRunEnqueuer(targets, new FakeOutbox() as any, { findTypeIntegration: async () => PlatformType.GITHUB });
    const counter = new CountingCounter();
    const uc = new RuntimeRunRepoTokensUseCase(config({ runTokenSecret: SECRET }), clock, await storeWith(r), builder, counter, enqueuer, environments);
    return { r, uc, issued, counter };
}

const body = (r: ReturnType<typeof run>) => ({ v: 1, scope: { runId: r.runId, attempt: r.attempt } });

describe('fresh download tokens for a Run whose own expired', () => {
    it('mints one token per side of the Run\'s repository, sealed for the Run', async () => {
        const s = await setup();
        const out = await s.uc.execute({ authorization: bearer(s.r), body: body(s.r) });
        expect(openSealed(out.repoToken, s.r.runId)).toMatch(/^token-repo-/);
        expect(openSealed(out.prRepoToken, s.r.runId)).toMatch(/^token-repo-/);
        expect(out.repoToken).not.toBe(out.prRepoToken);
        expect(out).not.toHaveProperty('workspace');
        expect(s.issued.every((i) => i.repositoryId === REPO)).toBe(true);
    });

    it('a multi-repository Run gets every other repository\'s too, each side its own', async () => {
        const s = await setup({ workspace: true });
        const out = await s.uc.execute({ authorization: bearer(s.r), body: body(s.r) });
        expect(out.workspace).toHaveLength(1);
        expect(out.workspace![0].repositoryId).toBe('repo-billing');
        expect(openSealed(out.workspace![0].sealedRepoToken, s.r.runId)).toMatch(/^token-repo-billing-/);
        expect(openSealed(out.workspace![0].sealedPrRepoToken!, s.r.runId)).toMatch(/^token-repo-billing-/);
    });

    it('refuses a multi-repository Run whose environment is gone instead of handing out the PR repository\'s tokens alone', async () => {
        const s = await setup({ workspace: true, environment: null });
        await expect(s.uc.execute({ authorization: bearer(s.r), body: body(s.r) })).rejects.toBeInstanceOf(NotFoundException);
    });

    it('refuses a missing or foreign token, another attempt, and a finished Run, and mints nothing', async () => {
        const s = await setup();
        await expect(s.uc.execute({ authorization: undefined, body: body(s.r) })).rejects.toBeInstanceOf(UnauthorizedException);
        // A valid token of another Run for this Run's scope.
        await expect(s.uc.execute({ authorization: bearer(s.r, { runId: 'run-other' }), body: body(s.r) })).rejects.toBeInstanceOf(ForbiddenException);
        // Another org's Run answers 404, never 403, so ids cannot be probed across tenants.
        await expect(s.uc.execute({ authorization: bearer(s.r, { organizationId: 'org-other' }), body: body(s.r) })).rejects.toBeInstanceOf(NotFoundException);
        await expect(s.uc.execute({ authorization: bearer(s.r), body: { v: 1, scope: { runId: s.r.runId, attempt: 2 } } })).rejects.toBeInstanceOf(ForbiddenException);
        const done = await setup({ state: 'regression' as any });
        await expect(done.uc.execute({ authorization: bearer(done.r), body: body(done.r) })).rejects.toBeInstanceOf(ConflictException);
        expect([...s.issued, ...done.issued]).toHaveLength(0);
    });

    it('past its calls for one attempt: 429 too_many_token_requests, nothing minted', async () => {
        const s = await setup();
        for (let i = 0; i < RUN_REPO_TOKENS_CALLS_MAX; i++) await s.uc.execute({ authorization: bearer(s.r), body: body(s.r) });
        const minted = s.issued.length;
        const refused = await s.uc.execute({ authorization: bearer(s.r), body: body(s.r) }).catch((e) => e);
        expect(refused).toBeInstanceOf(HttpException);
        expect((refused as HttpException).getStatus()).toBe(429);
        expect((refused as HttpException).getResponse()).toMatchObject({ code: 'too_many_token_requests' });
        expect(s.issued).toHaveLength(minted);
    });
});
