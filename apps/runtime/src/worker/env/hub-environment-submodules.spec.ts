import { bundleRepoToken } from '@libs/runtime/contracts/repo-token-bundle';

import { devSealKey } from '../../testing/dev-seal-key';
import { SealedSecretOpener } from '../secrets/sealed-tokens';
import { HubClient, HubEnvironmentClient } from './hub-environment-runtime';

// A recipe that lists git submodules: the product seals the repository's token with one per submodule repository
// (repo-token-bundle.ts). The worker opens it, sends the hub the repository's own token as before, and the submodules of the
// claim's commit as claim.acquire submodules, to a cell that names the feature.

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const PIN = '6'.repeat(40);
const secrets = new SealedSecretOpener(devSealKey());
const seal = (plain: string) => secrets.seal(plain, 'run-1');
type Call = { url: string; body: any };
const repo = { provider: 'github' as const, fullName: 'acme/verse', apiBase: 'https://api.github.com' };

const hub = (calls: Call[], wants: any[], unnamed: string[]) =>
    new HubClient({
        cellDirectory: {
            reserveCell: async (_org: string, want?: any) => {
                wants.push(want);
                if (want?.requiredFeatures?.some((f: string) => unnamed.includes(f))) return { refused: 'feature_unavailable' as const, features: want.requiredFeatures };
                return { cellId: 'cell-a', replicaUrl: 'https://hub-1', owner: 'kodus' as const };
            },
            replicaForClaim: async () => 'https://hub-1',
        },
        hubBaseUrl: 'https://hub',
        postImpl: async (url, _headers, body) => {
            calls.push({ url, body: JSON.parse(body) });
            return { status: 200, text: '{}' };
        },
    });

const client = (calls: Call[], wants: any[], token: string, unnamed: string[] = []) =>
    new HubEnvironmentClient(hub(calls, wants, unnamed), secrets, {
        correlationId: 'corr',
        organizationId: 'org-a',
        runId: 'run-1',
        repo,
        repositoryId: 'r-verse',
        sealedRepoToken: seal(token),
        tokenBinding: 'run-1',
        imageId: 'img',
        expose: [],
    });

const acquire = (sha: string) => ({ organizationId: 'org-a', environmentId: 'env-1', runId: 'run-1', ref: { side: 'base', sha }, consumer: 'runtime', idempotencyKey: 'run-1:base:1' }) as any;
const bundled = bundleRepoToken('ghs_repo', [{ path: 'legacy/app/packages/commons', fullName: 'acme/commons', token: 'ghs_commons', pins: { [A]: PIN } }]);

describe('HubEnvironmentClient with git submodules', () => {
    it('sends the repository token and the submodules of the claim commit, asking a cell that names submodules', async () => {
        const calls: Call[] = [];
        const wants: any[] = [];
        await client(calls, wants, bundled).acquire(acquire(A));
        expect(wants[0]).toMatchObject({ requiredFeatures: ['submodules'] });
        expect(calls).toHaveLength(1);
        expect(calls[0].body).toMatchObject({
            repo,
            repoToken: 'ghs_repo',
            submodules: [{ path: 'legacy/app/packages/commons', repo: { ...repo, fullName: 'acme/commons' }, sha: PIN, repoToken: 'ghs_commons' }],
        });
    });

    it('a token with no submodules is sent as before, with no submodules field and no feature asked', async () => {
        const calls: Call[] = [];
        const wants: any[] = [];
        await client(calls, wants, 'ghs_repo').acquire(acquire(A));
        expect(calls[0].body.repoToken).toBe('ghs_repo');
        expect(calls[0].body.submodules).toBeUndefined();
        expect(wants[0]?.requiredFeatures).toBeUndefined();
    });

    it('a submodule the product resolved for another commit blocks the claim, nothing reserved or sent', async () => {
        const calls: Call[] = [];
        const wants: any[] = [];
        const out = await client(calls, wants, bundled).acquire(acquire(B));
        expect(out).toMatchObject({ status: 'blocked', blockers: [{ kind: 'platform', signature: 'submodule_unavailable', message: expect.stringContaining('legacy/app/packages/commons') }] });
        expect(calls).toHaveLength(0);
        expect(wants).toHaveLength(0);
    });

    it('a commit of a SHA-256 repository asks for a cell that names sha256Commits: the claim\'s own or a submodule\'s', async () => {
        const own: any[] = [];
        await client([], own, 'ghs_repo').acquire(acquire('a'.repeat(64)));
        expect(own[0]).toMatchObject({ requiredFeatures: ['sha256Commits'] });

        const pinned: any[] = [];
        const token = bundleRepoToken('ghs_repo', [{ path: 'packages/commons', fullName: 'acme/commons', token: 'ghs_commons', pins: { [A]: '6'.repeat(64) } }]);
        await client([], pinned, token).acquire(acquire(A));
        expect(pinned[0]).toMatchObject({ requiredFeatures: ['submodules', 'sha256Commits'] });
    });

    it('no connected cell names sha256Commits: blocked as a host too old for SHA-256 commits, not as a source the hub could not serve', async () => {
        const calls: Call[] = [];
        const own = await client(calls, [], 'ghs_repo', ['sha256Commits']).acquire(acquire('a'.repeat(64)));
        expect(own).toMatchObject({ status: 'blocked', blockers: [{ kind: 'platform', signature: 'sha256_commits_unsupported', message: expect.stringContaining('sha256Commits') }] });

        const token = bundleRepoToken('ghs_repo', [{ path: 'packages/commons', fullName: 'acme/commons', token: 'ghs_commons', pins: { [A]: '6'.repeat(64) } }]);
        const pinned = await client(calls, [], token, ['sha256Commits']).acquire(acquire(A));
        expect(pinned).toMatchObject({ status: 'blocked', blockers: [{ signature: 'sha256_commits_unsupported' }] });
        expect(calls).toHaveLength(0);
    });
});
