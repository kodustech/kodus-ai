jest.mock('../../../ee/configs/environment/environment', () => ({ environment: {} }), { virtual: true });

import { BadGatewayException, ServiceUnavailableException } from '@nestjs/common';

import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { RepositoryDownloadTokenError } from '@libs/platform/infrastructure/adapters/services/github/repository-download-token';

import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';

import { sealingKeyFrom } from '@libs/runtime/run/sealed-secret';
import { isSourceTicket, openSourceTicket } from '@libs/runtime/run/source-ticket';

import { RuntimeSourceTarballUseCase } from '../application/use-cases/source-tarball.use-case';
import { repositoryAccessProblemOf } from '../domain/ports';
import { CodeManagementRepoTokenIssuer, CodeManagementSourceTarballAdapter } from '../infrastructure/repo-token-issuer.adapter';

const SEAL_KEY = randomBytes(32).toString('hex');
const PAT = 'ghp_runtime_pat_example';

const input = { organizationId: 'org-a', teamId: 'team-a', repositoryId: '123', repositoryName: 'acme/shop' };

function setup(platform: PlatformType | null, issue = jest.fn().mockResolvedValue({ token: 'ghs_x', expiresAt: 'e' })) {
    const codeManagement = { connectionIdFor: jest.fn().mockResolvedValue('connection-b'), getTypeIntegration: jest.fn().mockResolvedValue(platform) };
    return { issue, codeManagement, issuer: new CodeManagementRepoTokenIssuer(codeManagement as any, { issueRepositoryDownloadToken: issue }, { secretSealKey: SEAL_KEY }) };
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

    it('other platforms and orgs without integration answer 503', async () => {
        for (const p of [PlatformType.GITLAB, PlatformType.BITBUCKET, PlatformType.AZURE_REPOS, PlatformType.FORGEJO, null]) {
            const t = setup(p);
            await expect(t.issuer.issue(input)).rejects.toBeInstanceOf(ServiceUnavailableException);
            expect(t.issue).not.toHaveBeenCalled();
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
        const issuer = new CodeManagementRepoTokenIssuer(codeManagement as any, { issueRepositoryDownloadToken: issue }, {});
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

describe('source ticket redeemed for the commit tarball', () => {
    const sha = 'b'.repeat(40);
    const now = new Date();

    async function ticket() {
        const t = setup(PlatformType.GITHUB, jest.fn().mockRejectedValue(new RepositoryDownloadTokenError('personal_token', 'PAT')));
        return t.issuer.issue(input);
    }

    function redeem(stream: jest.Mock, opts: { clock?: () => Date; codeManagement?: object } = {}) {
        const codeManagement = opts.codeManagement ?? { connectionIdFor: jest.fn().mockResolvedValue('connection-b'), getTypeIntegration: jest.fn().mockResolvedValue(PlatformType.GITHUB) };
        const adapter = new CodeManagementSourceTarballAdapter(codeManagement as any, { streamRepositoryTarball: stream });
        return new RuntimeSourceTarballUseCase({ secretSealKey: SEAL_KEY }, adapter, opts.clock ?? (() => now));
    }

    const okStream = () => jest.fn().mockResolvedValue({ status: 200, body: Readable.toWeb(Readable.from([Buffer.from('tar-gz-bytes')])), contentLength: 12 });

    async function text(stream: NodeJS.ReadableStream) {
        const chunks: Buffer[] = [];
        for await (const c of stream) chunks.push(Buffer.from(c as Buffer));
        return Buffer.concat(chunks).toString();
    }

    it('streams the tarball of that commit of the repository the ticket names, with the org connection', async () => {
        const stream = okStream();
        const out = await redeem(stream).execute({ body: { ticket: await ticket(), sha } });
        expect(await text(out.stream)).toBe('tar-gz-bytes');
        expect(stream).toHaveBeenCalledWith(expect.objectContaining({
            organizationAndTeamData: { organizationId: 'org-a', teamId: 'team-a', integrationId: 'connection-b' },
            repositoryId: '123', repositoryName: 'acme/shop', sha,
        }));
    });

    it('400 on a bad body, 401 on a forged or foreign ticket, 403 on an expired one, before any download', async () => {
        const stream = okStream();
        const good = await ticket();
        await expect(redeem(stream).execute({ body: { ticket: good, sha: 'main' } })).rejects.toMatchObject({ status: 400 });
        await expect(redeem(stream).execute({ body: { ticket: good, sha, extra: 1 } })).rejects.toMatchObject({ status: 400 });
        await expect(redeem(stream).execute({ body: { ticket: PAT, sha } })).rejects.toMatchObject({ status: 401 });
        await expect(redeem(stream).execute({ body: { ticket: good.slice(0, -4) + 'AAAA', sha } })).rejects.toMatchObject({ status: 401 });
        const later = () => new Date(Date.now() + 2 * 3_600_000);
        await expect(redeem(stream, { clock: later }).execute({ body: { ticket: good, sha } })).rejects.toMatchObject({ status: 403 });
        expect(stream).not.toHaveBeenCalled();
    });

    it('404 when GitHub has no such commit, 502 otherwise, 403 when the repository is no longer connected', async () => {
        await expect(redeem(jest.fn().mockResolvedValue({ status: 404 })).execute({ body: { ticket: await ticket(), sha } })).rejects.toMatchObject({ status: 404 });
        await expect(redeem(jest.fn().mockResolvedValue({ status: 500 })).execute({ body: { ticket: await ticket(), sha } })).rejects.toMatchObject({ status: 502 });
        await expect(redeem(jest.fn().mockRejectedValue(new Error('net'))).execute({ body: { ticket: await ticket(), sha } })).rejects.toMatchObject({ status: 502 });
        const gone = { connectionIdFor: jest.fn().mockResolvedValue(undefined), getTypeIntegration: jest.fn() };
        const stream = okStream();
        await expect(redeem(stream, { codeManagement: gone }).execute({ body: { ticket: await ticket(), sha } })).rejects.toMatchObject({ status: 403 });
        expect(stream).not.toHaveBeenCalled();
    });

    it('refuses a tarball announced above 2 GiB without streaming it', async () => {
        const stream = jest.fn().mockResolvedValue({ status: 200, body: Readable.toWeb(Readable.from([Buffer.from('x')])), contentLength: 2 * 1024 ** 3 + 1 });
        await expect(redeem(stream).execute({ body: { ticket: await ticket(), sha } })).rejects.toMatchObject({ status: 502 });
    });
});
