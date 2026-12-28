jest.mock('../../../ee/configs/environment/environment', () => ({ environment: {} }), { virtual: true });

import { randomBytes } from 'node:crypto';

import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { sealingKeyFrom } from '@libs/runtime/run/sealed-secret';
import { mintSourceTicket } from '@libs/runtime/run/source-ticket';

import { RuntimeSourceTarballUseCase } from '../application/use-cases/source-tarball.use-case';
import { CodeManagementSourceTarballAdapter, isAllowedSourceLink } from '../infrastructure/repo-token-issuer.adapter';

// POST /internal/runtime/source-tarball/link: the forge's own signed archive URL in place of the bytes, so the cell
// downloads from GitHub and nothing crosses the hub. Only an https codeload URL pinned to the commit ever leaves.

const SEAL_KEY = randomBytes(32).toString('hex');
const sha = 'e'.repeat(40);
const now = new Date();
const input = { organizationId: 'org-a', teamId: 'team-a', repositoryId: '123', repositoryName: 'acme/shop' };
const expected = { organizationId: input.organizationId, repositoryId: input.repositoryId, repositoryName: input.repositoryName };
const ticket = (fields = input) => mintSourceTicket({ ...fields, expiresAt: new Date(now.getTime() + 3_600_000).toISOString() }, sealingKeyFrom(SEAL_KEY));
const signed = `https://codeload.github.com/acme/shop/legacy.tar.gz/${sha}?token=SIGNEDtoken123`;

function world(opts: { platform?: PlatformType; location?: string; answer?: object; listed?: boolean } = {}) {
    const codeManagement = {
        connectionIdFor: jest.fn().mockResolvedValue('connection-b'),
        getTypeIntegration: jest.fn().mockResolvedValue(opts.platform ?? PlatformType.GITHUB),
        streamRepositoryArchive: jest.fn(),
        repositorySourceApiHost: jest.fn().mockResolvedValue('api.github.com'),
        repositoryArchiveLink: jest.fn().mockResolvedValue(opts.answer ?? { kind: 'link', location: opts.location ?? signed, apiHost: 'api.github.com' }),
    };
    const listings = jest.fn(async () => (opts.listed === false ? [] : [{ integrationId: 'connection-b', repository: { id: '123' } }]));
    const adapter = new CodeManagementSourceTarballAdapter(codeManagement as any, { findRepositoryListings: listings });
    return { codeManagement, listings, useCase: new RuntimeSourceTarballUseCase({ secretSealKey: SEAL_KEY }, adapter, () => now) };
}

describe('source ticket answered as the forge\'s signed link', () => {
    it('answers GitHub\'s codeload URL of the commit, after the same scope checks as a redeem, and never streams', async () => {
        const w = world();

        await expect(w.useCase.link({ body: { ticket: ticket(), sha, ...expected } })).resolves.toEqual({ url: signed });
        expect(w.listings).toHaveBeenCalledWith(expect.objectContaining({ teamId: 'team-a', integrationIds: ['connection-b'], repository: { id: '123' } }));
        expect(w.codeManagement.repositoryArchiveLink).toHaveBeenCalledWith(expect.objectContaining({ repository: { id: '123', name: 'acme/shop' }, sha }));
        expect(w.codeManagement.streamRepositoryArchive).not.toHaveBeenCalled();
    });

    it('answers the link of a SHA-256 repository\'s commit, and none for a commit cut to 40 characters', async () => {
        const sha256 = '0123456789abcdef'.repeat(4);
        const link = (commit: string) => `https://codeload.github.com/acme/shop/legacy.tar.gz/${commit}?token=SIGNEDtoken123`;
        const ask = (location: string) => world({ location }).useCase.link({ body: { ticket: ticket(), sha: sha256, ...expected } });
        await expect(ask(link(sha256))).resolves.toEqual({ url: link(sha256) });
        await expect(ask(link(sha256.slice(0, 40)))).resolves.toEqual({ url: null, reason: 'link_not_allowed' });
    });

    it('a ticket of another org is 403 source_mismatch before any lookup, and a repository no longer connected is 403', async () => {
        const w = world();
        const other = ticket({ organizationId: 'org-b', teamId: 'team-b', repositoryId: '777', repositoryName: 'other/shop' });
        await expect(w.useCase.link({ body: { ticket: other, sha, organizationId: 'org-a', repositoryId: '777' } })).rejects.toMatchObject({ status: 403, response: { error: 'source_mismatch' } });
        expect(w.codeManagement.connectionIdFor).not.toHaveBeenCalled();

        const gone = world({ listed: false });
        await expect(gone.useCase.link({ body: { ticket: ticket(), sha, ...expected } })).rejects.toMatchObject({ status: 403 });
        expect(gone.codeManagement.repositoryArchiveLink).not.toHaveBeenCalled();
    });

    it('a redirect outside codeload.github.com, over http, of another commit or with user info falls back (url null), and is never answered', async () => {
        for (const location of [
            `https://evil.example/acme/shop/legacy.tar.gz/${sha}?token=x`,
            `https://codeload.github.com.evil.example/acme/shop/legacy.tar.gz/${sha}`,
            `http://codeload.github.com/acme/shop/legacy.tar.gz/${sha}`,
            `https://codeload.github.com/acme/shop/legacy.tar.gz/${'f'.repeat(40)}`,
            `https://u:p@codeload.github.com/acme/shop/legacy.tar.gz/${sha}`,
            `https://codeload.github.com:8443/acme/shop/legacy.tar.gz/${sha}`,
            `https://codeload.github.com/acme/shop/legacy.tar.gz/${sha}?token=x&redirect=https://evil.example`,
            'not a url',
        ]) {
            const w = world({ location });
            await expect(w.useCase.link({ body: { ticket: ticket(), sha, ...expected } })).resolves.toEqual({ url: null, reason: 'link_not_allowed' });
        }
    });

    it('a platform or connection with no signed URL (GitLab, a GHES server) answers url null with its reason: the worker stages', async () => {
        const gitlab = world({ platform: PlatformType.GITLAB });
        await expect(gitlab.useCase.link({ body: { ticket: ticket(), sha, ...expected } })).resolves.toEqual({ url: null, reason: 'platform_has_no_signed_archive_url' });
        expect(gitlab.codeManagement.repositoryArchiveLink).not.toHaveBeenCalled();

        const ghes = world({ answer: { kind: 'none', reason: 'self_hosted_server' } });
        await expect(ghes.useCase.link({ body: { ticket: ticket(), sha, ...expected } })).resolves.toEqual({ url: null, reason: 'self_hosted_server' });
    });
});

describe('isAllowedSourceLink', () => {
    it('allows only https codeload.github.com pinned to the commit, a public repository\'s URL without a token included', () => {
        expect(isAllowedSourceLink(signed, sha)).toBe(true);
        expect(isAllowedSourceLink(`https://codeload.github.com/acme/shop/legacy.tar.gz/${sha}`, sha)).toBe(true);
        expect(isAllowedSourceLink(`https://codeload.github.com/acme/shop/legacy.tar.gz/${sha}#x`, sha)).toBe(false);
        expect(isAllowedSourceLink(`https://codeload.github.com/acme/shop/legacy.zip/${sha}`, sha)).toBe(false);
        expect(isAllowedSourceLink(`https://ghes.example.test/_codeload/acme/shop/legacy.tar.gz/${sha}`, sha)).toBe(false);
    });
});
