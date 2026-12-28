jest.mock('../../../ee/configs/environment/environment', () => ({ environment: {} }), { virtual: true });

import { BadGatewayException, ServiceUnavailableException } from '@nestjs/common';

import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { RepositoryDownloadTokenError } from '@libs/platform/infrastructure/adapters/services/github/repository-download-token';

import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';

import { sealingKeyFrom, sealSecret } from '@libs/runtime/run/sealed-secret';
import { isSourceTicket, mintSourceTicket, openSourceTicket, SOURCE_TICKET_PREFIX, sourceScope } from '@libs/runtime/run/source-ticket';

import { RuntimeSourceTarballUseCase, SOURCE_REDEEM_MAX_IN_FLIGHT, SourceTarballBusyException } from '../application/use-cases/source-tarball.use-case';
import { repositoryAccessProblemOf } from '../domain/ports';
import { CodeManagementRepoTokenIssuer, CodeManagementSourceTarballAdapter } from '../infrastructure/repo-token-issuer.adapter';

const SEAL_KEY = randomBytes(32).toString('hex');
const PAT = 'ghp_runtime_pat_example';

const input = { organizationId: 'org-a', teamId: 'team-a', repositoryId: '123', repositoryName: 'acme/shop' };

/** The team's connected repositories: only repository 123 of connection-b. */
const connectedListings = () =>
    jest.fn(async ({ integrationIds, repository }: { integrationIds: string[]; repository: { id?: string } }) =>
        integrationIds.includes('connection-b') && repository.id === '123' ? [{ integrationId: 'connection-b', repository: { id: '123' } }] : [],
    );

function setup(platform: PlatformType | null, issue = jest.fn().mockResolvedValue({ token: 'ghs_x', expiresAt: 'e' }), listings = connectedListings()) {
    const codeManagement = { connectionIdFor: jest.fn().mockResolvedValue('connection-b'), getTypeIntegration: jest.fn().mockResolvedValue(platform) };
    return {
        issue,
        codeManagement,
        listings,
        issuer: new CodeManagementRepoTokenIssuer(codeManagement as any, { issueRepositoryDownloadToken: issue }, { findRepositoryListings: listings }, { secretSealKey: SEAL_KEY }),
    };
}

describe('CodeManagementRepoTokenIssuer', () => {
    it('GitHub: the one-repo download token of that org and repository', async () => {
        const t = setup(PlatformType.GITHUB);
        await expect(t.issuer.issue(input)).resolves.toBe('ghs_x');
        expect(t.codeManagement.connectionIdFor).toHaveBeenCalledWith({ organizationId: 'org-a', teamId: 'team-a' }, { id: '123', fullName: 'acme/shop' });
        expect(t.issue).toHaveBeenCalledWith({ organizationAndTeamData: { organizationId: 'org-a', teamId: 'team-a', integrationId: 'connection-b' }, repositoryId: '123' });
    });

    it('does not issue a token for an unresolved repository', async () => {
        const t = setup(PlatformType.GITHUB);
        t.codeManagement.connectionIdFor.mockResolvedValue(undefined);
        await expect(t.issuer.issue(input)).rejects.toBeInstanceOf(ServiceUnavailableException);
        expect(t.issue).not.toHaveBeenCalled();
    });

    // Only a GitHub App narrows a credential to one repository: every other platform's stays in the product.
    it('GitLab, Bitbucket, Azure Repos and Forgejo get a source ticket for that repository, never a credential', async () => {
        for (const p of [PlatformType.GITLAB, PlatformType.BITBUCKET, PlatformType.AZURE_REPOS, PlatformType.FORGEJO]) {
            const t = setup(p);
            const token = await t.issuer.issue(input);
            expect(isSourceTicket(token)).toBe(true);
            expect(openSourceTicket(token, sealingKeyFrom(SEAL_KEY), new Date())).toMatchObject({ v: 1, ...input });
            expect(t.issue).not.toHaveBeenCalled();
        }
    });

    it('an org without a Git integration, or a platform with no repository source, answers 503', async () => {
        for (const p of [null, PlatformType.AZURE_BOARDS]) {
            const t = setup(p);
            await expect(t.issuer.issue(input)).rejects.toBeInstanceOf(ServiceUnavailableException);
            expect(t.issue).not.toHaveBeenCalled();
        }
    });

    it('a ticket is never issued for a repository the team no longer connects, on any platform', async () => {
        for (const p of [PlatformType.GITLAB, PlatformType.AZURE_REPOS]) {
            const t = setup(p, undefined, jest.fn().mockResolvedValue([]));
            await expect(t.issuer.issue(input)).rejects.toBeInstanceOf(ServiceUnavailableException);
        }
    });

    // The PAT is not narrowed to one repository: it never leaves the product.
    it('a PAT connection gets a source ticket for that org, team and repository, never the PAT', async () => {
        const t = setup(PlatformType.GITHUB, jest.fn().mockRejectedValue(new RepositoryDownloadTokenError('personal_token', 'PAT')));
        const token = await t.issuer.issue(input);
        expect(isSourceTicket(token)).toBe(true);
        expect(token).not.toContain(PAT);
        expect(token).not.toContain('acme/shop');
        const fields = openSourceTicket(token, sealingKeyFrom(SEAL_KEY), new Date());
        expect(fields).toMatchObject({ v: 1, ...input });
        const ttl = Date.parse(fields.expiresAt) - Date.now();
        expect(ttl).toBeGreaterThan(59 * 60_000);
        expect(ttl).toBeLessThanOrEqual(3_600_000);
    });

    it('a PAT connection without the seal key is 503, never a plain answer', async () => {
        const issue = jest.fn().mockRejectedValue(new RepositoryDownloadTokenError('personal_token', 'PAT'));
        const codeManagement = { connectionIdFor: jest.fn().mockResolvedValue('connection-b'), getTypeIntegration: jest.fn().mockResolvedValue(PlatformType.GITHUB) };
        const issuer = new CodeManagementRepoTokenIssuer(codeManagement as any, { issueRepositoryDownloadToken: issue }, { findRepositoryListings: connectedListings() }, {});
        await expect(issuer.issue(input)).rejects.toBeInstanceOf(ServiceUnavailableException);
    });

    it('no stored credential is 503, a widened token is 502, a platform error is 502 without its details', async () => {
        const pat = setup(PlatformType.GITHUB, jest.fn().mockRejectedValue(new RepositoryDownloadTokenError('unsupported_auth', 'PAT')));
        await expect(pat.issuer.issue(input)).rejects.toBeInstanceOf(ServiceUnavailableException);
        const wide = setup(PlatformType.GITHUB, jest.fn().mockRejectedValue(new RepositoryDownloadTokenError('unexpected_scope', 'x')));
        await expect(wide.issuer.issue(input)).rejects.toBeInstanceOf(BadGatewayException);
        const boom = setup(PlatformType.GITHUB, jest.fn().mockRejectedValue(new Error('secret request detail')));
        await expect(boom.issuer.issue(input)).rejects.toThrow('GitHub did not issue the repository download token');
    });

    // A single connection used to skip the check: connectionIdFor answers the
    // only connection whatever the repository, so a repository the team removed
    // (or never connected) still got a token or a ticket.
    it('mints nothing for a repository not in the team\'s connected repositories, with one connection too', async () => {
        for (const reason of [undefined, 'personal_token'] as const) {
            const issue = reason ? jest.fn().mockRejectedValue(new RepositoryDownloadTokenError(reason, 'PAT')) : undefined;
            const t = setup(PlatformType.GITHUB, issue);
            const error = await t.issuer.issue({ ...input, repositoryId: '999' }).catch((e: unknown) => e);
            expect(error).toBeInstanceOf(ServiceUnavailableException);
            expect(repositoryAccessProblemOf(error)).toBe('repository_unreachable');
            expect(t.issue).not.toHaveBeenCalled();
            expect(t.listings).toHaveBeenCalledWith({ teamId: 'team-a', integrationIds: ['connection-b'], repository: { id: '999' } });
        }
    });

    // The trigger answers these on the PR instead of retrying: no retry changes them, an admin does.
    it('a PAT connection and a missing installation name the access problem an admin must fix, still as 503', async () => {
        for (const [reason, problem] of [
            ['unsupported_auth', 'repository_unreachable'],
            ['no_installation', 'repository_unreachable'],
        ] as const) {
            const t = setup(PlatformType.GITHUB, jest.fn().mockRejectedValue(new RepositoryDownloadTokenError(reason, 'x')));
            const error = await t.issuer.issue(input).catch((e: unknown) => e);
            expect(error).toBeInstanceOf(ServiceUnavailableException);
            expect(repositoryAccessProblemOf(error)).toBe(problem);
        }
        const boom = setup(PlatformType.GITHUB, jest.fn().mockRejectedValue(new Error('timeout')));
        expect(repositoryAccessProblemOf(await boom.issuer.issue(input).catch((e: unknown) => e))).toBeUndefined();
    });
});

/** The identity the worker expects: the ticket's org and repository. */
const expected = { organizationId: input.organizationId, repositoryId: input.repositoryId, repositoryName: input.repositoryName };

describe('source ticket redeemed for the commit tarball', () => {
    const sha = 'b'.repeat(40);
    const now = new Date();

    async function ticket() {
        const t = setup(PlatformType.GITHUB, jest.fn().mockRejectedValue(new RepositoryDownloadTokenError('personal_token', 'PAT')));
        return t.issuer.issue(input);
    }

    function redeem(stream: jest.Mock, opts: { clock?: () => Date; codeManagement?: object; listings?: jest.Mock } = {}) {
        const codeManagement = opts.codeManagement ?? { connectionIdFor: jest.fn().mockResolvedValue('connection-b'), getTypeIntegration: jest.fn().mockResolvedValue(PlatformType.GITHUB) };
        const adapter = new CodeManagementSourceTarballAdapter({ ...codeManagement, streamRepositoryArchive: stream, repositorySourceApiHost: jest.fn().mockResolvedValue('api.github.com') } as any, { findRepositoryListings: opts.listings ?? connectedListings() });
        return new RuntimeSourceTarballUseCase({ secretSealKey: SEAL_KEY }, adapter, opts.clock ?? (() => now));
    }

    const okStream = () => jest.fn().mockResolvedValue({ status: 200, body: Readable.toWeb(Readable.from([Buffer.from('tar-gz-bytes')])), contentLength: 12, apiHost: 'api.github.com', format: 'tar.gz' });

    async function text(stream: NodeJS.ReadableStream) {
        const chunks: Buffer[] = [];
        for await (const c of stream) chunks.push(Buffer.from(c as Buffer));
        return Buffer.concat(chunks).toString();
    }

    it('streams the tarball of that commit of the repository the ticket names, with the org connection', async () => {
        const stream = okStream();
        const out = await redeem(stream).execute({ body: { ticket: await ticket(), sha, ...expected } });
        expect(await text(out.stream)).toBe('tar-gz-bytes');
        expect(stream).toHaveBeenCalledWith(expect.objectContaining({
            organizationAndTeamData: { organizationId: 'org-a', teamId: 'team-a', integrationId: 'connection-b' },
            repository: { id: '123', name: 'acme/shop' }, sha,
        }));
    });

    it('400 on a bad body, 401 on a forged or foreign ticket, 410 on an expired one, before any download', async () => {
        const stream = okStream();
        const good = await ticket();
        await expect(redeem(stream).execute({ body: { ticket: good, sha: 'main', ...expected } })).rejects.toMatchObject({ status: 400 });
        await expect(redeem(stream).execute({ body: { ticket: good, sha, ...expected, extra: 1 } })).rejects.toMatchObject({ status: 400 });
        await expect(redeem(stream).execute({ body: { ticket: PAT, sha, ...expected } })).rejects.toMatchObject({ status: 401 });
        await expect(redeem(stream).execute({ body: { ticket: good.slice(0, -4) + 'AAAA', sha, ...expected } })).rejects.toMatchObject({ status: 401 });
        const later = () => new Date(Date.now() + 2 * 3_600_000);
        await expect(redeem(stream, { clock: later }).execute({ body: { ticket: good, sha, ...expected } })).rejects.toMatchObject({ status: 410 });
        expect(stream).not.toHaveBeenCalled();
    });

    it('401 on a ticket sealed with the raw seal key instead of its HKDF subkey', async () => {
        const stream = okStream();
        const fields = { v: 1, ...input, expiresAt: new Date(Date.now() + 3_600_000).toISOString() };
        const raw = SOURCE_TICKET_PREFIX + sealSecret(JSON.stringify(fields), sealingKeyFrom(SEAL_KEY), 'runtime-source-ticket');
        await expect(redeem(stream).execute({ body: { ticket: raw, sha, ...expected } })).rejects.toMatchObject({ status: 401 });
        const sub = mintSourceTicket({ ...input, expiresAt: fields.expiresAt }, sealingKeyFrom(SEAL_KEY));
        await expect(redeem(stream).execute({ body: { ticket: sub, sha, ...expected } })).resolves.toBeDefined();
    });

    it('403 when the repository the ticket names left the team\'s connected repositories, with one connection too', async () => {
        const stream = okStream();
        await expect(redeem(stream, { listings: jest.fn().mockResolvedValue([]) }).execute({ body: { ticket: await ticket(), sha, ...expected } })).rejects.toMatchObject({ status: 403 });
        expect(stream).not.toHaveBeenCalled();
    });

    it('502 when the connected-repositories check itself fails, without the error', async () => {
        const stream = okStream();
        await expect(redeem(stream, { listings: jest.fn().mockRejectedValue(new Error('db down')) }).execute({ body: { ticket: await ticket(), sha, ...expected } })).rejects.toMatchObject({ status: 502 });
        expect(stream).not.toHaveBeenCalled();
    });

    it(`503 busy past ${SOURCE_REDEEM_MAX_IN_FLIGHT} redemptions in flight; a closed stream frees its slot`, async () => {
        // Bodies that stay open until the test ends them.
        const pending: Readable[] = [];
        const stream = jest.fn(async () => {
            const body = new Readable({ read() {} });
            pending.push(body);
            return { status: 200, body: Readable.toWeb(body), apiHost: 'api.github.com', format: 'tar.gz' };
        });
        const useCase = redeem(stream);
        const good = await ticket();
        const outs = [];
        for (let i = 0; i < SOURCE_REDEEM_MAX_IN_FLIGHT; i++) outs.push(await useCase.execute({ body: { ticket: good, sha, ...expected } }));
        const busy = await useCase.execute({ body: { ticket: good, sha, ...expected } }).catch((e: unknown) => e);
        expect(busy).toBeInstanceOf(SourceTarballBusyException);
        expect(busy).toMatchObject({ status: 503, retryAfterSeconds: 5 });
        expect(stream).toHaveBeenCalledTimes(SOURCE_REDEEM_MAX_IN_FLIGHT);

        pending[0].push(null);
        await text(outs[0].stream);
        await new Promise((r) => setImmediate(r));
        await expect(useCase.execute({ body: { ticket: good, sha, ...expected } })).resolves.toBeDefined();
        for (const out of outs) out.stream.destroy();
    });

    it('a refused redemption frees its slot', async () => {
        const useCase = redeem(jest.fn().mockResolvedValue({ status: 404 }));
        const good = await ticket();
        for (let i = 0; i < SOURCE_REDEEM_MAX_IN_FLIGHT + 2; i++) {
            await expect(useCase.execute({ body: { ticket: good, sha, ...expected } })).rejects.toMatchObject({ status: 404 });
        }
    });

    it('404 when GitHub has no such commit, 502 otherwise, 403 when the repository is no longer connected', async () => {
        await expect(redeem(jest.fn().mockResolvedValue({ status: 404 })).execute({ body: { ticket: await ticket(), sha, ...expected } })).rejects.toMatchObject({ status: 404 });
        await expect(redeem(jest.fn().mockResolvedValue({ status: 500 })).execute({ body: { ticket: await ticket(), sha, ...expected } })).rejects.toMatchObject({ status: 502 });
        await expect(redeem(jest.fn().mockRejectedValue(new Error('net'))).execute({ body: { ticket: await ticket(), sha, ...expected } })).rejects.toMatchObject({ status: 502 });
        const gone = { connectionIdFor: jest.fn().mockResolvedValue(undefined), getTypeIntegration: jest.fn() };
        const stream = okStream();
        await expect(redeem(stream, { codeManagement: gone }).execute({ body: { ticket: await ticket(), sha, ...expected } })).rejects.toMatchObject({ status: 403 });
        expect(stream).not.toHaveBeenCalled();
    });

    it('refuses a tarball announced above 2 GiB without streaming it', async () => {
        const stream = jest.fn().mockResolvedValue({ status: 200, body: Readable.toWeb(Readable.from([Buffer.from('x')])), contentLength: 2 * 1024 ** 3 + 1, apiHost: 'api.github.com', format: 'tar.gz' });
        await expect(redeem(stream).execute({ body: { ticket: await ticket(), sha, ...expected } })).rejects.toMatchObject({ status: 502 });
    });
});

describe('source ticket: expected identity and source scope', () => {
    const sha = 'c'.repeat(40);
    const now = new Date();
    const orgB = { organizationId: 'org-b', teamId: 'team-b', repositoryId: '777', repositoryName: 'other/shop' };

    function mint(fields: typeof input = input, expiresAt = new Date(now.getTime() + 3_600_000)) {
        return mintSourceTicket({ ...fields, expiresAt: expiresAt.toISOString() }, sealingKeyFrom(SEAL_KEY));
    }

    function world(opts: { integrationId?: string; apiHost?: string; stream?: jest.Mock } = {}) {
        const integrationId = opts.integrationId ?? 'connection-b';
        const codeManagement = { connectionIdFor: jest.fn().mockResolvedValue(integrationId), getTypeIntegration: jest.fn().mockResolvedValue(PlatformType.GITHUB) };
        const listings = jest.fn(async () => [{ integrationId, repository: { id: 'any' } }]);
        const apiHost = opts.apiHost ?? 'api.github.com';
        const stream = opts.stream ?? jest.fn(async () => ({ status: 200, body: Readable.toWeb(Readable.from([Buffer.from('tar')])), contentLength: 3, apiHost, format: 'tar.gz' }));
        const repositorySourceApiHost = jest.fn().mockResolvedValue(apiHost);
        const adapter = new CodeManagementSourceTarballAdapter({ ...codeManagement, streamRepositoryArchive: stream, repositorySourceApiHost } as any, { findRepositoryListings: listings });
        const useCase = new RuntimeSourceTarballUseCase({ secretSealKey: SEAL_KEY }, adapter, () => now);
        return { useCase, codeManagement, listings, stream, repositorySourceApiHost };
    }

    const body = (ticket: string, identity: Record<string, unknown> = expected) => ({ body: { ticket, sha, ...identity } });

    it('a ticket of org B redeemed or authorized as org A is 403 source_mismatch, before any lookup or GitHub call', async () => {
        const w = world();
        const asA = { organizationId: input.organizationId, repositoryId: orgB.repositoryId, repositoryName: orgB.repositoryName };
        for (const call of [() => w.useCase.execute(body(mint(orgB), asA)), () => w.useCase.authorize(body(mint(orgB), asA))]) {
            const error = await call().catch((e: unknown) => e);
            expect(error).toMatchObject({ status: 403, response: { error: 'source_mismatch' } });
        }
        expect(w.stream).not.toHaveBeenCalled();
        expect(w.repositorySourceApiHost).not.toHaveBeenCalled();
        expect(w.codeManagement.connectionIdFor).not.toHaveBeenCalled();
        expect(w.listings).not.toHaveBeenCalled();
    });

    it('403 source_mismatch when the repository id or name differs; the name compares case-insensitively', async () => {
        const w = world();
        const ticket = mint();
        for (const identity of [
            { organizationId: input.organizationId, repositoryId: '999' },
            { organizationId: input.organizationId, repositoryName: 'acme/other' },
            { organizationId: input.organizationId, repositoryId: '999', repositoryName: input.repositoryName },
        ]) {
            await expect(w.useCase.execute(body(ticket, identity))).rejects.toMatchObject({ status: 403, response: { error: 'source_mismatch' } });
            await expect(w.useCase.authorize(body(ticket, identity))).rejects.toMatchObject({ status: 403, response: { error: 'source_mismatch' } });
        }
        expect(w.stream).not.toHaveBeenCalled();
        await expect(w.useCase.authorize(body(ticket, { organizationId: input.organizationId, repositoryName: 'ACME/Shop' }))).resolves.toBeDefined();
        await expect(w.useCase.authorize(body(ticket, { organizationId: input.organizationId, repositoryId: input.repositoryId }))).resolves.toBeDefined();
    });

    it('400 without organizationId, or without both repositoryId and repositoryName', async () => {
        const w = world();
        const ticket = mint();
        for (const identity of [{ repositoryId: input.repositoryId }, { organizationId: input.organizationId }]) {
            await expect(w.useCase.execute(body(ticket, identity))).rejects.toMatchObject({ status: 400 });
            await expect(w.useCase.authorize(body(ticket, identity))).rejects.toMatchObject({ status: 400 });
        }
    });

    it('logs a mismatch with ids only, never the ticket', async () => {
        const w = world();
        const warn = jest.spyOn((w.useCase as any).logger, 'warn').mockImplementation(() => undefined);
        const ticket = mint(orgB);
        await w.useCase.execute(body(ticket)).catch(() => undefined);
        expect(warn).toHaveBeenCalledTimes(1);
        const logged = JSON.stringify(warn.mock.calls);
        expect(logged).not.toContain(ticket);
        expect(logged).not.toContain(ticket.slice(SOURCE_TICKET_PREFIX.length, SOURCE_TICKET_PREFIX.length + 24));
        expect(warn.mock.calls[0][0]).toMatchObject({ metadata: { organizationId: 'org-b', expectedOrganizationId: 'org-a', mismatch: 'organization' } });
    });

    it('authorize answers the scope the redeem carries, without calling GitHub', async () => {
        const w = world();
        const ticket = mint();
        const { scope } = await w.useCase.authorize(body(ticket));
        expect(scope).toMatch(/^[0-9a-f]{32}$/);
        expect(w.stream).not.toHaveBeenCalled();
        expect(w.listings).toHaveBeenCalledWith(expect.objectContaining({ teamId: 'team-a', integrationIds: ['connection-b'], repository: { id: '123' } }));

        const out = await w.useCase.execute(body(ticket));
        out.stream.destroy();
        expect(out.scope).toBe(scope);
        expect(scope).toBe(sourceScope(sealingKeyFrom(SEAL_KEY), {
            organizationId: 'org-a', teamId: 'team-a', integrationId: 'connection-b', platform: 'github', apiHost: 'api.github.com', repositoryId: '123',
        }));
    });

    it('the scope differs for another org, team, connection, GHES host instead of github.com, or repository id', async () => {
        const base = (await world().useCase.authorize(body(mint()))).scope;
        const other = async (fields: typeof input, opts: Parameters<typeof world>[0] = {}) => {
            const identity = { organizationId: fields.organizationId, repositoryId: fields.repositoryId };
            const viaAuthorize = (await world(opts).useCase.authorize(body(mint(fields), identity))).scope;
            const redeemed = await world(opts).useCase.execute(body(mint(fields), identity));
            redeemed.stream.destroy();
            expect(redeemed.scope).toBe(viaAuthorize);
            return viaAuthorize;
        };
        const scopes = [
            await other({ ...input, organizationId: 'org-c' }),
            await other({ ...input, teamId: 'team-c' }),
            await other(input, { integrationId: 'connection-c' }),
            await other(input, { apiHost: 'ghes.example.test' }),
            await other({ ...input, repositoryId: '124' }),
        ];
        expect(new Set([base, ...scopes]).size).toBe(6);
    });

    it('an expired ticket is 410 on the redeem and on the authorize', async () => {
        const w = world();
        const old = mint(input, new Date(now.getTime() - 1));
        await expect(w.useCase.execute(body(old))).rejects.toMatchObject({ status: 410 });
        await expect(w.useCase.authorize(body(old))).rejects.toMatchObject({ status: 410 });
        expect(w.codeManagement.connectionIdFor).not.toHaveBeenCalled();
    });

    it('authorize is 403 when the repository left the team, 502 when the check fails', async () => {
        const w = world();
        w.listings.mockResolvedValueOnce([]);
        await expect(w.useCase.authorize(body(mint()))).rejects.toMatchObject({ status: 403 });
        w.repositorySourceApiHost.mockRejectedValueOnce(new Error('db down'));
        await expect(w.useCase.authorize(body(mint()))).rejects.toMatchObject({ status: 502 });
        w.repositorySourceApiHost.mockRejectedValueOnce(new RepositoryDownloadTokenError('unsupported_auth', 'none'));
        await expect(w.useCase.authorize(body(mint()))).rejects.toMatchObject({ status: 403 });
    });

    it(`redeems and authorizes share the ${SOURCE_REDEEM_MAX_IN_FLIGHT} in-flight slots`, async () => {
        const pending: Readable[] = [];
        const stream = jest.fn(async () => {
            const b = new Readable({ read() {} });
            pending.push(b);
            return { status: 200, body: Readable.toWeb(b), apiHost: 'api.github.com', format: 'tar.gz' };
        });
        const w = world({ stream });
        const ticket = mint();
        const outs = [];
        for (let i = 0; i < SOURCE_REDEEM_MAX_IN_FLIGHT; i++) outs.push(await w.useCase.execute(body(ticket)));
        await expect(w.useCase.authorize(body(ticket))).rejects.toBeInstanceOf(SourceTarballBusyException);
        expect(w.repositorySourceApiHost).not.toHaveBeenCalled();
        for (const out of outs) out.stream.destroy();
        await new Promise((r) => setImmediate(r));

        // An authorize in flight holds a slot too, and frees it once answered.
        let answer!: (host: string) => void;
        w.repositorySourceApiHost.mockImplementation(() => new Promise<string>((r) => { answer = r; }));
        for (let i = 0; i < SOURCE_REDEEM_MAX_IN_FLIGHT - 1; i++) outs.push(await w.useCase.execute(body(ticket)));
        const authorizing = w.useCase.authorize(body(ticket));
        await new Promise((r) => setImmediate(r));
        await expect(w.useCase.execute(body(ticket))).rejects.toBeInstanceOf(SourceTarballBusyException);
        answer('api.github.com');
        await expect(authorizing).resolves.toMatchObject({ scope: expect.any(String) });
        const last = await w.useCase.execute(body(ticket));
        last.stream.destroy();
        for (const out of outs) out.stream.destroy();
    });
});

describe('source ticket on every Git platform', () => {
    const sha = 'd'.repeat(40);
    const now = new Date();
    const ticketFor = () => mintSourceTicket({ ...input, expiresAt: new Date(now.getTime() + 3_600_000).toISOString() }, sealingKeyFrom(SEAL_KEY));

    function world(platform: PlatformType, format: 'tar.gz' | 'zip', apiHost = 'gitlab.example.test') {
        const codeManagement = {
            connectionIdFor: jest.fn().mockResolvedValue('connection-b'),
            getTypeIntegration: jest.fn().mockResolvedValue(platform),
            streamRepositoryArchive: jest.fn(async () => ({ status: 200, body: Readable.toWeb(Readable.from([Buffer.from('archive')])), contentLength: 7, apiHost, format })),
            repositorySourceApiHost: jest.fn().mockResolvedValue(apiHost),
        };
        const adapter = new CodeManagementSourceTarballAdapter(codeManagement as any, { findRepositoryListings: connectedListings() });
        return { codeManagement, useCase: new RuntimeSourceTarballUseCase({ secretSealKey: SEAL_KEY }, adapter, () => now) };
    }

    it('redeems from the connection platform, passes a zip through as zip, and scopes it to that platform', async () => {
        const gitlab = world(PlatformType.GITLAB, 'tar.gz');
        const azure = world(PlatformType.AZURE_REPOS, 'zip');
        const outGitlab = await gitlab.useCase.execute({ body: { ticket: ticketFor(), sha, ...expected } });
        const outAzure = await azure.useCase.execute({ body: { ticket: ticketFor(), sha, ...expected } });
        expect(outGitlab.format).toBe('tar.gz');
        expect(outAzure.format).toBe('zip');
        expect(gitlab.codeManagement.streamRepositoryArchive).toHaveBeenCalledWith(expect.objectContaining({ repository: { id: '123', name: 'acme/shop' }, sha }));
        // Same org, team, connection, host and repository id on two platforms: two scopes, never one shared archive.
        const sameHostAzure = world(PlatformType.AZURE_REPOS, 'zip', 'gitlab.example.test');
        const a = await gitlab.useCase.authorize({ body: { ticket: ticketFor(), sha, ...expected } });
        const b = await sameHostAzure.useCase.authorize({ body: { ticket: ticketFor(), sha, ...expected } });
        expect(a.scope).not.toBe(b.scope);
        outGitlab.stream.destroy();
        outAzure.stream.destroy();
    });
});
