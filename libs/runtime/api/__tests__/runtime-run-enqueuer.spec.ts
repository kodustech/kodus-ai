import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import type { ConnectionRepositoryHint } from '@libs/integrations/domain/integrations/contracts/integration.service.contracts';
import type { RunTarget } from '@libs/runtime-publish/domain/run-target';
import type { RuntimeRunRequested } from '@libs/runtime/run';

import { NoGitConnectionForRunException, RuntimeRunEnqueuer, type RuntimePlatformResolver } from '../application/runtime-run-enqueuer.service';

const ORG = 'org-1';
const TEAM = 'team-1';
const REPO = 'repo-gh';

function request(): RuntimeRunRequested {
    return {
        runId: '7d0e6f53-4c8f-4f4e-9b9a-2b4c8f0d1e2a',
        attempt: 1,
        correlationId: 'c-1',
        requestedAt: '2026-12-10T22:09:20.000Z',
        organizationId: ORG,
        teamId: TEAM,
        repository: { id: REPO, name: 'shop', fullName: 'acme/shop' },
        pullRequest: { number: 2, headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40), fork: false },
        environment: { environmentId: 'env-1', imageId: 'img-1', expose: [] },
        diff: [],
        repoToken: 'sealed:v1:token',
        runToken: 'sealed:v1:run',
        trigger: 'comment',
    } as unknown as RuntimeRunRequested;
}

/**
 * A team with two Git connections (a GitHub App and a PAT, say): by org and team alone no connection answers
 * (`connection_ambiguous`), the repository picks the one that lists it.
 */
function twoConnections(): RuntimePlatformResolver & { calls: Array<ConnectionRepositoryHint | undefined> } {
    const calls: Array<ConnectionRepositoryHint | undefined> = [];
    return {
        calls,
        findTypeIntegration: async (_input, repository) => {
            calls.push(repository);
            return repository?.id === REPO ? PlatformType.GITHUB : null;
        },
    };
}

function enqueuerWith(platforms: RuntimePlatformResolver) {
    const targets: RunTarget[] = [];
    const outbox: unknown[] = [];
    const enqueuer = new RuntimeRunEnqueuer(
        { record: async (t: RunTarget) => void targets.push(t), get: async () => null },
        { create: async (m: unknown) => void outbox.push(m), createBatch: async () => undefined } as never,
        platforms,
    );
    return { enqueuer, targets, outbox };
}

describe('RuntimeRunEnqueuer', () => {
    // Finding (QA): `@kody runtime` on a team with two Git connections died on every retry with "The organization has
    // no Git integration to publish the Run on", because the platform was resolved by org and team alone.
    it('resolves the platform by the Run repository, so a team with two Git connections still gets its Run', async () => {
        const platforms = twoConnections();
        const { enqueuer, targets, outbox } = enqueuerWith(platforms);

        await enqueuer.enqueue(request());

        expect(platforms.calls).toEqual([{ id: REPO, name: 'shop', fullName: 'acme/shop' }]);
        expect(targets).toHaveLength(1);
        expect(targets[0]).toMatchObject({ repositoryId: REPO, platform: PlatformType.GITHUB });
        expect(outbox).toHaveLength(1);
    });

    it('still refuses a Run whose repository no Git connection serves, and records nothing', async () => {
        const { enqueuer, targets, outbox } = enqueuerWith({ findTypeIntegration: async () => null });

        // Typed, so the PR trigger answers it on the PR instead of retrying it five times in silence.
        await expect(enqueuer.enqueue(request())).rejects.toBeInstanceOf(NoGitConnectionForRunException);
        expect(targets).toHaveLength(0);
        expect(outbox).toHaveLength(0);
    });

    it('lets a failed connection lookup throw as itself, so the event is retried instead of answered as a skip', async () => {
        const down = new Error('connection terminated');
        const { enqueuer, targets, outbox } = enqueuerWith({ findTypeIntegration: async () => { throw down; } });

        await expect(enqueuer.enqueue(request())).rejects.toBe(down);
        expect(targets).toHaveLength(0);
        expect(outbox).toHaveLength(0);
    });
});
