import { SOURCE_LINK_PATH, SOURCE_TICKET_PREFIX } from '@libs/runtime/run/source-ticket';

import { devSealKey } from '../../testing/dev-seal-key';
import { SealedSecretOpener } from '../secrets/sealed-tokens';
import { HubClient, HubEnvironmentClient } from './hub-environment-runtime';
import { ProductSourceStager, type SourceLinkOutcome, type SourceStageInput, type SourceStageOutcome, type SourceStager } from './source-stager';

// A repository whose download token is a source ticket, on GitHub with a PAT: the worker asks the product for GitHub's
// own signed archive URL first and hands the hub repoSource { kind: 'link', url }, so the cell downloads from GitHub and
// no byte crosses the hub (AWS egress). Anything else, and a fleet without linkSource, stays on the staged hub path.

const A = 'a'.repeat(40);
const TICKET = `${SOURCE_TICKET_PREFIX}sealed-fields-of-the-ticket`;
const PAT = 'ghp_runtime_pat_example';
const LINK = `https://codeload.github.com/acme/app/legacy.tar.gz/${A}?token=SIGNEDtoken123`;
const DIGEST = 'd'.repeat(64);
const secrets = new SealedSecretOpener(devSealKey());
const repo = { provider: 'github' as const, fullName: 'acme/app', apiBase: 'https://api.github.com' };
const acquire = { organizationId: 'org-a', environmentId: 'env-1', runId: 'run-1', ref: { side: 'base', sha: A }, consumer: 'runtime', idempotencyKey: 'run-1:base:1' } as any;
type Call = { url: string; body: any };

class FakeStager implements SourceStager {
    readonly staged: SourceStageInput[] = [];
    readonly linked: SourceStageInput[] = [];
    constructor(private readonly answer: SourceLinkOutcome) {}
    async stage(input: SourceStageInput): Promise<SourceStageOutcome> {
        this.staged.push(input);
        return { source: { kind: 'hub', key: `sources/org-a/${'1'.repeat(32)}/${input.sha}.tar.gz`, sha256: DIGEST, size: 42 } };
    }
    async link(input: SourceStageInput): Promise<SourceLinkOutcome> {
        this.linked.push(input);
        return this.answer;
    }
}

function world(stager: SourceStager, reserve: (want: any) => any = () => ({ cellId: 'cell-a', replicaUrl: 'https://hub-1', owner: 'kodus' as const })) {
    const calls: Call[] = [];
    const wants: any[] = [];
    const hub = new HubClient({
        cellDirectory: { reserveCell: async (_org: string, want?: any) => (wants.push(want), reserve(want)), replicaForClaim: async () => 'https://hub-1' },
        hubBaseUrl: 'https://hub',
        postImpl: async (url, _headers, body) => {
            calls.push({ url, body: JSON.parse(body) });
            return { status: 200, text: '{}' };
        },
    });
    const client = new HubEnvironmentClient(hub, secrets, { correlationId: 'corr', organizationId: 'org-a', runId: 'run-1', repo, repositoryId: 'r-app', sealedRepoToken: secrets.seal(TICKET, 'run-1'), tokenBinding: 'run-1', imageId: 'img', expose: [], sources: stager });
    return { client, calls, wants };
}

describe('HubEnvironmentClient with the forge\'s signed link', () => {
    it('sends the link to a linkSource cell in place of a staged object: nothing staged, never the ticket', async () => {
        const stager = new FakeStager({ link: { kind: 'link', url: LINK } });
        const w = world(stager);

        await w.client.acquire(acquire);

        expect(stager.linked).toHaveLength(1);
        expect(stager.staged).toHaveLength(0);
        expect(w.wants[0]).toMatchObject({ requiredFeatures: ['linkSource'] });
        expect(w.calls).toHaveLength(1);
        expect(w.calls[0].body).toMatchObject({ repo, repoSource: { kind: 'link', url: LINK } });
        expect(w.calls[0].body.repoToken).toBeUndefined();
        expect(JSON.stringify(w.calls[0].body)).not.toContain(TICKET);
    });

    it('no link (GitLab, a self-hosted server, a redirect not allowed): staged for the hub as before', async () => {
        const stager = new FakeStager({ none: 'self_hosted_server' });
        const w = world(stager);

        await w.client.acquire(acquire);

        expect(stager.staged).toHaveLength(1);
        expect(w.wants[0]).toMatchObject({ requiredFeatures: ['hubSource'] });
        expect(w.calls[0].body.repoSource).toMatchObject({ kind: 'hub', sha256: DIGEST });
    });

    it('no cell names linkSource: the same claim again with its source staged for the hub', async () => {
        const stager = new FakeStager({ link: { kind: 'link', url: LINK } });
        const w = world(stager, (want) =>
            want?.requiredFeatures?.includes('linkSource') ? { refused: 'feature_unavailable' as const, features: ['linkSource' as const] } : { cellId: 'cell-a', replicaUrl: 'https://hub-1', owner: 'kodus' as const },
        );

        await w.client.acquire(acquire);

        expect(w.wants.map((x) => x.requiredFeatures)).toEqual([['linkSource'], ['hubSource']]);
        expect(stager.staged).toHaveLength(1);
        expect(w.calls).toHaveLength(1);
        expect(w.calls[0].body.repoSource).toMatchObject({ kind: 'hub' });
        expect(JSON.stringify(w.calls[0].body)).not.toContain('codeload');
    });
});

describe('ProductSourceStager.link', () => {
    const input = { ticket: TICKET, sha: A, organizationId: 'org-a', repositoryId: 'r-app', repositoryName: 'acme/app', repo: 'primary' };
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    function stager(answer: () => Promise<Response>, links?: boolean) {
        const posts: Array<{ url: string; body: any }> = [];
        const logs: Array<Record<string, unknown>> = [];
        const s = new ProductSourceStager({
            productBaseUrl: 'https://api.example/',
            s3: {} as any,
            prefix: '',
            fetch: (async (url: string, init: RequestInit) => {
                posts.push({ url, body: JSON.parse(String(init.body)) });
                return answer();
            }) as typeof fetch,
            log: (f) => logs.push(f),
            ...(links === undefined ? {} : { links }),
        });
        return { s, posts, logs };
    }

    it('asks the product with the ticket and the expected identity, reads the wrapped answer, and never logs the URL', async () => {
        const t = stager(async () => json({ statusCode: 200, type: 'Object', data: { url: LINK } }));

        await expect(t.s.link(input)).resolves.toEqual({ link: { kind: 'link', url: LINK } });
        expect(t.posts).toEqual([{ url: `https://api.example/${SOURCE_LINK_PATH}`, body: { ticket: TICKET, sha: A, organizationId: 'org-a', repositoryId: 'r-app', repositoryName: 'acme/app' } }]);
        expect(JSON.stringify(t.logs)).not.toContain('SIGNEDtoken123');
    });

    it('a link of another host or commit, a refusal or no answer is none: the caller stages', async () => {
        for (const answer of [
            async () => json({ data: { url: `https://evil.example/acme/app/legacy.tar.gz/${A}` } }),
            async () => json({ data: { url: `https://codeload.github.com/acme/app/legacy.tar.gz/${'b'.repeat(40)}` } }),
            async () => json({ data: { url: PAT } }),
            async () => json({ message: 'no' }, 403),
            async () => {
                throw new TypeError('fetch failed');
            },
        ]) {
            const t = stager(answer);
            const out = await t.s.link(input);
            expect('none' in out).toBe(true);
            expect(JSON.stringify(t.logs)).not.toContain('evil.example');
        }
        await expect(stager(async () => json({ data: { url: null, reason: 'platform_has_no_signed_archive_url' } })).s.link(input)).resolves.toEqual({ none: 'platform_has_no_signed_archive_url' });
    });

    it('RUNTIME_SOURCE_LINK=off asks nothing', async () => {
        const t = stager(async () => json({ data: { url: LINK } }), false);
        await expect(t.s.link(input)).resolves.toEqual({ none: 'links_off' });
        expect(t.posts).toHaveLength(0);
    });
});
