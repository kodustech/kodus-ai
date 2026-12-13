import { type ClaimWorkspace } from '@libs/runtime/run';
import { SOURCE_TICKET_PREFIX } from '@libs/runtime/run/source-ticket';

import { devSealKey } from '../../testing/dev-seal-key';
import { SealedSecretOpener } from '../secrets/sealed-tokens';
import { HubClient, HubEnvironmentClient } from './hub-environment-runtime';
import type { SourceStageInput, SourceStageOutcome, SourceStager } from './source-stager';

// A repository whose download token is a source ticket (an org's personal token stays in the product): the worker
// stages the commit's tarball before it reserves a cell, and the hub gets repoSource { kind: 'hub', key, sha256, size } in
// place of repoToken.

const A = 'a'.repeat(40);
const C = 'c'.repeat(40);
const TICKET = `${SOURCE_TICKET_PREFIX}sealed-fields-of-the-ticket`;
const secrets = new SealedSecretOpener(devSealKey());
const seal = (plain: string) => secrets.seal(plain, 'run-1');
type Call = { url: string; body: any };
const DIGEST = 'd'.repeat(64);
const hub = (calls: Call[], wants: any[] = [], order: string[] = []) =>
    new HubClient({
        cellDirectory: {
            reserveCell: async (_org: string, want?: any) => {
                order.push('reserve');
                wants.push(want);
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
const repo = { provider: 'github' as const, fullName: 'acme/app', apiBase: 'https://api.github.com' };

// The product's scope of the repository (opaque): the fake derives one per repository name.
const scopeOf = (name: string) => (name === 'acme/app' ? '1'.repeat(32) : '2'.repeat(32));
const keyOf = (i: SourceStageInput) => `sources/${i.organizationId}/${scopeOf(i.repositoryName ?? '')}/${i.sha}.tar.gz`;
const S_APP = '1'.repeat(32);
const S_BILL = '2'.repeat(32);

class FakeStager implements SourceStager {
    readonly staged: SourceStageInput[] = [];
    inFlight = 0;
    maxInFlight = 0;
    constructor(
        private readonly fail?: { failed: string; signature: 'source_unavailable' | 'source_expired' },
        private readonly order: string[] = [],
    ) {}
    async stage(input: SourceStageInput): Promise<SourceStageOutcome> {
        this.staged.push(input);
        this.order.push(`stage:${input.repo}`);
        this.inFlight++;
        this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
        await new Promise((r) => setTimeout(r, 5));
        this.inFlight--;
        return this.fail ?? { source: { kind: 'hub', key: keyOf(input), sha256: DIGEST, size: 42 } };
    }
}

const client = (calls: Call[], opts: { token?: string; sources?: SourceStager; workspace?: ClaimWorkspace; wants?: any[]; order?: string[]; repositoryId?: string } = {}) =>
    new HubEnvironmentClient(hub(calls, opts.wants, opts.order), secrets, {
        correlationId: 'corr',
        organizationId: 'org-a',
        runId: 'run-1',
        repo,
        repositoryId: opts.repositoryId ?? 'r-app',
        sealedRepoToken: seal(opts.token ?? TICKET),
        tokenBinding: 'run-1',
        imageId: 'img',
        expose: [],
        ...(opts.sources ? { sources: opts.sources } : {}),
        ...(opts.workspace ? { workspace: opts.workspace } : {}),
    });

const acquire = { organizationId: 'org-a', environmentId: 'env-1', runId: 'run-1', ref: { side: 'base', sha: A }, consumer: 'runtime', idempotencyKey: 'run-1:base:1' } as any;

describe('HubEnvironmentClient with a source ticket', () => {
    it('stages the commit before it reserves a cell, asks a hubSource cell, and sends the object with its digest, never the ticket', async () => {
        const calls: Call[] = [];
        const wants: any[] = [];
        const order: string[] = [];
        const sources = new FakeStager(undefined, order);
        await client(calls, { sources, wants, order }).acquire(acquire);
        expect(sources.staged).toEqual([{ ticket: TICKET, sha: A, organizationId: 'org-a', repositoryId: 'r-app', repositoryName: 'acme/app', repo: 'primary' }]);
        expect(order).toEqual(['stage:primary', 'reserve']);
        expect(wants[0]).toMatchObject({ requiredFeatures: ['hubSource'] });
        expect(calls).toHaveLength(1);
        expect(calls[0].body).toMatchObject({ repo, repoSource: { kind: 'hub', key: `sources/org-a/${S_APP}/${A}.tar.gz`, sha256: DIGEST, size: 42 } });
        expect(calls[0].body.repoToken).toBeUndefined();
        expect(JSON.stringify(calls[0].body)).not.toContain(TICKET);
    });

    it('no cell that names hubSource: blocked source_unavailable, nothing sent', async () => {
        const calls: Call[] = [];
        const h = new HubClient({
            cellDirectory: { reserveCell: async () => ({ refused: 'feature_unavailable' as const, features: ['hubSource' as const] }), replicaForClaim: async () => 'https://hub-1' },
            hubBaseUrl: 'https://hub',
            postImpl: async (url, _headers, body) => {
                calls.push({ url, body: JSON.parse(body) });
                return { status: 200, text: '{}' };
            },
        });
        const c = new HubEnvironmentClient(h, secrets, { correlationId: 'corr', organizationId: 'org-a', runId: 'run-1', repo, repositoryId: 'r-app', sealedRepoToken: seal(TICKET), tokenBinding: 'run-1', imageId: 'img', expose: [], sources: new FakeStager() });
        const out = await c.acquire(acquire);
        expect(out).toMatchObject({ status: 'blocked', blockers: [{ kind: 'platform', signature: 'source_unavailable', message: expect.stringContaining('hubSource') }] });
        expect(calls).toHaveLength(0);
    });

    it('a repository known by name only (a preview, a session) sends its name and no invented id', async () => {
        const calls: Call[] = [];
        const sources = new FakeStager();
        const c = new HubEnvironmentClient(hub(calls), secrets, { correlationId: 'corr', organizationId: 'org-a', runId: 'run-1', repo, sealedRepoToken: seal(TICKET), tokenBinding: 'run-1', imageId: 'img', expose: [], sources });
        await c.acquire(acquire);
        expect(sources.staged).toEqual([{ ticket: TICKET, sha: A, organizationId: 'org-a', repositoryName: 'acme/app', repo: 'primary' }]);
    });

    it('an expired ticket blocks the claim source_expired, nothing reserved or sent', async () => {
        const calls: Call[] = [];
        const wants: any[] = [];
        const out = await client(calls, { sources: new FakeStager({ failed: 'the source ticket expired before it was redeemed', signature: 'source_expired' }), wants }).acquire(acquire);
        expect(out).toMatchObject({ status: 'blocked', blockers: [{ kind: 'platform', signature: 'source_expired' }] });
        expect(wants).toHaveLength(0);
        expect(calls).toHaveLength(0);
    });

    describe('an expired ticket on a Run with refreshTokens (it waited for room past the ticket\'s hour)', () => {
        const FRESH = `${SOURCE_TICKET_PREFIX}fresh-fields-of-the-ticket`;
        /** Expired for every ticket but FRESH. */
        class ExpiringStager extends FakeStager {
            override async stage(input: SourceStageInput): Promise<SourceStageOutcome> {
                if (input.ticket !== FRESH) {
                    this.staged.push(input);
                    return { failed: 'the source ticket expired before it was redeemed', signature: 'source_expired' };
                }
                return super.stage(input);
            }
        }
        const withRefresh = (calls: Call[], sources: SourceStager, refreshTokens: () => Promise<any>) =>
            new HubEnvironmentClient(hub(calls), secrets, {
                correlationId: 'corr',
                organizationId: 'org-a',
                runId: 'run-1',
                repo,
                repositoryId: 'r-app',
                sealedRepoToken: seal(TICKET),
                tokenBinding: 'run-1',
                imageId: 'img',
                expose: [],
                sources,
                refreshTokens,
            });

        it('asks for new tokens once, stages again with them, and sends the claim', async () => {
            const calls: Call[] = [];
            const sources = new ExpiringStager();
            const refreshTokens = jest.fn(async () => ({ sealedRepoToken: seal(FRESH), sealedPrRepoToken: seal(FRESH) }));
            const out = await withRefresh(calls, sources, refreshTokens).acquire(acquire);
            expect(refreshTokens).toHaveBeenCalledTimes(1);
            expect(sources.staged.map((s) => s.ticket)).toEqual([TICKET, FRESH]);
            expect(out).not.toMatchObject({ status: 'blocked' });
            expect(calls).toHaveLength(1);
            expect(calls[0].body).toMatchObject({ repoSource: { kind: 'hub', sha256: DIGEST } });
            expect(JSON.stringify(calls[0].body)).not.toContain(FRESH);
        });

        it('the PR side then stages with its own fresh token, without asking again', async () => {
            const calls: Call[] = [];
            const sources = new ExpiringStager();
            const refreshTokens = jest.fn(async () => ({ sealedRepoToken: seal(FRESH), sealedPrRepoToken: seal(FRESH) }));
            const c = withRefresh(calls, sources, refreshTokens);
            await c.acquire(acquire);
            await c.acquire({ ...acquire, ref: { side: 'pr', sha: C }, idempotencyKey: 'run-1:pr:1' });
            expect(refreshTokens).toHaveBeenCalledTimes(1);
            expect(sources.staged.map((s) => s.ticket)).toEqual([TICKET, FRESH, FRESH]);
            expect(calls).toHaveLength(2);
        });

        it('no fresh tokens to be had: blocked source_expired as before, nothing reserved or sent', async () => {
            const calls: Call[] = [];
            const out = await withRefresh(calls, new ExpiringStager(), async () => null).acquire(acquire);
            expect(out).toMatchObject({ status: 'blocked', blockers: [{ kind: 'platform', signature: 'source_expired' }] });
            expect(calls).toHaveLength(0);
        });

        it('a ticket that is still refused after new tokens: asked at most twice in all, then blocked', async () => {
            const calls: Call[] = [];
            const refreshTokens = jest.fn(async () => ({ sealedRepoToken: seal(TICKET) }));
            const c = withRefresh(calls, new ExpiringStager(), refreshTokens);
            for (let i = 0; i < 3; i++) expect(await c.acquire(acquire)).toMatchObject({ status: 'blocked', blockers: [{ signature: 'source_expired' }] });
            expect(refreshTokens).toHaveBeenCalledTimes(2);
            expect(calls).toHaveLength(0);
        });

        it('a refusal that is not an expiry never asks for new tokens', async () => {
            const calls: Call[] = [];
            const refreshTokens = jest.fn(async () => null);
            const out = await withRefresh(calls, new FakeStager({ failed: 'the product refused the source ticket (not valid)', signature: 'source_unavailable' }), refreshTokens).acquire(acquire);
            expect(out).toMatchObject({ status: 'blocked', blockers: [{ signature: 'source_unavailable' }] });
            expect(refreshTokens).not.toHaveBeenCalled();
        });
    });

    it('a forge token goes as before, with nothing staged', async () => {
        const calls: Call[] = [];
        const sources = new FakeStager();
        const wants: any[] = [];
        await client(calls, { token: 'ghs_installation', sources, wants }).acquire(acquire);
        expect(sources.staged).toHaveLength(0);
        expect(wants[0].requiredFeatures).toBeUndefined();
        expect(calls[0].body).toMatchObject({ repoToken: 'ghs_installation' });
        expect(calls[0].body.repoSource).toBeUndefined();
    });

    it('a redemption that fails blocks the claim source_unavailable before anything reaches the hub', async () => {
        const calls: Call[] = [];
        const wants: any[] = [];
        const out = await client(calls, { sources: new FakeStager({ failed: 'the product refused the source ticket (not valid)', signature: 'source_unavailable' }), wants }).acquire(acquire);
        expect(out).toMatchObject({ status: 'blocked', blockers: [{ kind: 'platform', signature: 'source_unavailable', message: expect.stringContaining('refused the source ticket') }] });
        expect(JSON.stringify(out)).not.toContain(TICKET);
        expect(wants).toHaveLength(0);
        expect(calls).toHaveLength(0);
    });

    it('without a source store the claim is blocked "no source store"', async () => {
        const calls: Call[] = [];
        const out = await client(calls).acquire(acquire);
        expect(out).toMatchObject({ status: 'blocked', blockers: [{ signature: 'source_unavailable', message: expect.stringContaining('no source store') }] });
        expect(calls).toHaveLength(0);
    });

    it('stages the primary and each member whose token is a ticket in parallel, and keeps a member token as it is', async () => {
        const calls: Call[] = [];
        const sources = new FakeStager();
        const ws: ClaimWorkspace = {
            primary: { repositoryId: 'r-app', fullName: 'acme/app', alias: 'app', base: { sha: A, sealedToken: seal(TICKET) }, pr: { sha: A, sealedToken: seal(TICKET) } },
            members: [
                { repositoryId: 'r-bill', fullName: 'acme/billing', alias: 'billing', base: { sha: C, sealedToken: seal(TICKET) }, pr: { sha: C, sealedToken: seal(TICKET) } },
                { repositoryId: 'r-ui', fullName: 'acme/ui', alias: 'ui', base: { sha: C, sealedToken: seal('ghs_ui') }, pr: { sha: C, sealedToken: seal('ghs_ui') } },
            ],
        };
        await client(calls, { sources, workspace: ws }).acquire(acquire);
        expect(sources.staged.map((s) => [s.repo, s.organizationId, s.repositoryId, s.repositoryName, s.sha])).toEqual([
            ['primary', 'org-a', 'r-app', 'acme/app', A],
            ['billing', 'org-a', 'r-bill', 'acme/billing', C],
        ]);
        expect(sources.maxInFlight).toBe(2);
        expect(calls[0].body).toMatchObject({
            repoSource: { kind: 'hub', key: `sources/org-a/${S_APP}/${A}.tar.gz`, sha256: DIGEST, size: 42 },
            repos: [
                { alias: 'billing', sha: C, repoSource: { kind: 'hub', key: `sources/org-a/${S_BILL}/${C}.tar.gz`, sha256: DIGEST, size: 42 } },
                { alias: 'ui', sha: C, repoToken: 'ghs_ui' },
            ],
        });
        expect(calls[0].body.repos[0].repoToken).toBeUndefined();
    });

    it("a member aliased primary with a ticket is blocked: the claim's own repository has that name", async () => {
        const calls: Call[] = [];
        const ws: ClaimWorkspace = {
            primary: { repositoryId: 'r-app', fullName: 'acme/app', alias: 'app', base: { sha: A, sealedToken: seal('ghs_app') }, pr: { sha: A, sealedToken: seal('ghs_app') } },
            members: [{ repositoryId: 'r-p', fullName: 'acme/primary', alias: 'primary', base: { sha: C, sealedToken: seal(TICKET) }, pr: { sha: C, sealedToken: seal(TICKET) } }],
        };
        const out = await client(calls, { sources: new FakeStager(), workspace: ws }).acquire(acquire);
        expect(out).toMatchObject({ status: 'blocked', blockers: [{ signature: 'source_unavailable', alias: 'primary' }] });
        expect(calls).toHaveLength(0);
    });
});
