import { type ClaimWorkspace } from '@libs/runtime/run';
import { SOURCE_TICKET_PREFIX } from '@libs/runtime/run/source-ticket';

import { claimIdFor } from '../../shared/claim-id';
import { devSealKey } from '../../testing/dev-seal-key';
import { SealedSecretOpener } from '../secrets/sealed-tokens';
import { HubClient, HubEnvironmentClient } from './hub-environment-runtime';
import type { SourceStageInput, SourceStager } from './source-stager';

// A repository whose download token is a source ticket (an org's personal token stays in the product): the worker
// stages the commit's tarball and the hub gets repoSource { kind: 'hub', key } in place of repoToken.

const A = 'a'.repeat(40);
const C = 'c'.repeat(40);
const TICKET = `${SOURCE_TICKET_PREFIX}sealed-fields-of-the-ticket`;
const secrets = new SealedSecretOpener(devSealKey());
const seal = (plain: string) => secrets.seal(plain, 'run-1');
type Call = { url: string; body: any };
const hub = (calls: Call[]) =>
    new HubClient({
        cellDirectory: { reserveCell: async () => ({ cellId: 'cell-a', replicaUrl: 'https://hub-1', owner: 'kodus' as const }), replicaForClaim: async () => 'https://hub-1' },
        hubBaseUrl: 'https://hub',
        postImpl: async (url, _headers, body) => {
            calls.push({ url, body: JSON.parse(body) });
            return { status: 200, text: '{}' };
        },
    });
const repo = { provider: 'github' as const, fullName: 'acme/app', apiBase: 'https://api.github.com' };

class FakeStager implements SourceStager {
    readonly staged: SourceStageInput[] = [];
    constructor(private readonly fail?: string) {}
    async stage(input: SourceStageInput) {
        this.staged.push(input);
        return this.fail ? { failed: this.fail } : { key: `sources/${input.organizationId}/${input.claimId}/${input.repo}.tar.gz` };
    }
}

const client = (calls: Call[], opts: { token?: string; sources?: SourceStager; workspace?: ClaimWorkspace } = {}) =>
    new HubEnvironmentClient(hub(calls), secrets, {
        correlationId: 'corr',
        organizationId: 'org-a',
        runId: 'run-1',
        repo,
        sealedRepoToken: seal(opts.token ?? TICKET),
        tokenBinding: 'run-1',
        imageId: 'img',
        expose: [],
        ...(opts.sources ? { sources: opts.sources } : {}),
        ...(opts.workspace ? { workspace: opts.workspace } : {}),
    });

const acquire = { organizationId: 'org-a', environmentId: 'env-1', runId: 'run-1', ref: { side: 'base', sha: A }, consumer: 'runtime', idempotencyKey: 'run-1:base:1' } as any;
const claimId = claimIdFor('org-a', 'run-1:base:1');

describe('HubEnvironmentClient with a source ticket', () => {
    it('stages the commit and sends the hub the object, never the ticket', async () => {
        const calls: Call[] = [];
        const sources = new FakeStager();
        await client(calls, { sources }).acquire(acquire);
        expect(sources.staged).toEqual([{ ticket: TICKET, sha: A, organizationId: 'org-a', claimId, repo: 'primary' }]);
        expect(calls).toHaveLength(1);
        expect(calls[0].body).toMatchObject({ repo, repoSource: { kind: 'hub', key: `sources/org-a/${claimId}/primary.tar.gz` } });
        expect(calls[0].body.repoToken).toBeUndefined();
        expect(JSON.stringify(calls[0].body)).not.toContain(TICKET);
    });

    it('a forge token goes as before, with nothing staged', async () => {
        const calls: Call[] = [];
        const sources = new FakeStager();
        await client(calls, { token: 'ghs_installation', sources }).acquire(acquire);
        expect(sources.staged).toHaveLength(0);
        expect(calls[0].body).toMatchObject({ repoToken: 'ghs_installation' });
        expect(calls[0].body.repoSource).toBeUndefined();
    });

    it('a redemption that fails blocks the claim source_unavailable before anything reaches the hub', async () => {
        const calls: Call[] = [];
        const out = await client(calls, { sources: new FakeStager('the product refused the source ticket (expired or not valid)') }).acquire(acquire);
        expect(out).toMatchObject({ status: 'blocked', blockers: [{ kind: 'platform', signature: 'source_unavailable', message: expect.stringContaining('refused the source ticket') }] });
        expect(JSON.stringify(out)).not.toContain(TICKET);
        expect(calls).toHaveLength(0);
    });

    it('without a source store the claim is blocked "no source store"', async () => {
        const calls: Call[] = [];
        const out = await client(calls).acquire(acquire);
        expect(out).toMatchObject({ status: 'blocked', blockers: [{ signature: 'source_unavailable', message: expect.stringContaining('no source store') }] });
        expect(calls).toHaveLength(0);
    });

    it('stages each member whose token is a ticket under its alias, and keeps a member token as it is', async () => {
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
        expect(sources.staged.map((s) => [s.repo, s.sha])).toEqual([
            ['primary', A],
            ['billing', C],
        ]);
        expect(calls[0].body).toMatchObject({
            repoSource: { kind: 'hub', key: `sources/org-a/${claimId}/primary.tar.gz` },
            repos: [
                { alias: 'billing', sha: C, repoSource: { kind: 'hub', key: `sources/org-a/${claimId}/billing.tar.gz` } },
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
