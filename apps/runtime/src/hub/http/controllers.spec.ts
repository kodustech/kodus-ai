import { MemberCleanupPendingError } from '../../shared/errors';
import { HttpException } from '@nestjs/common';

import { CellUnavailableError, ClaimScopeError } from '../hub-types';
import { InternalController } from './internal.controller';
import { PublicCellController } from './public-cell.controller';

const probe = { id: 'p1', origin: 'agent', purpose: 'x', expected: '400', compare: ['status'], spec: { kind: 'http', target: { service: 'web', port: 3000 }, method: 'GET', path: '/', timeoutMs: 1_000 } };
const STEP = '6f1d1b9a-6b1e-4f6a-9d7e-2f0a6b4c8d10';

const status = async (p: Promise<unknown>) => {
    try {
        await p;
        return 200;
    } catch (e) {
        return e instanceof HttpException ? e.getStatus() : 500;
    }
};

describe('hub HTTP', () => {
    it('the public health says nothing about connected cells; the internal one does', () => {
        const hub = { sessionsHeld: () => ['cell-a', 'cell-b'] } as any;
        expect(new PublicCellController(hub).health()).toEqual({ ok: true });
        expect(new InternalController(hub).health()).toEqual({ ok: true, cells: ['cell-a', 'cell-b'] });
    });

    it('hands a sandbox its planned tool layers, and refuses a plan that names a key or repeats an id', async () => {
        const acquireSandbox = jest.fn(async () => ({ status: 'blocked', blockers: [] }));
        const c = new InternalController({ acquireSandbox } as any);
        const plan = { id: 'kcliabc', installer: 'npm', argv: ['npm', 'install', '-g', 'x@1.0.0'], binary: 'x', registry: 'registry.npmjs.org' };
        await c.acquireSandbox('cell-a', { organizationId: 'org', idempotencyKey: 'sandbox:1', toolLayers: [plan] });
        expect(acquireSandbox).toHaveBeenCalledWith('cell-a', { organizationId: 'org', idempotencyKey: 'sandbox:1', toolLayers: [plan] });
        expect(await status(c.acquireSandbox('cell-a', { organizationId: 'org', idempotencyKey: 'sandbox:1', toolLayers: [{ ...plan, key: 'a'.repeat(64) }] }))).toBe(400);
        expect(await status(c.acquireSandbox('cell-a', { organizationId: 'org', idempotencyKey: 'sandbox:1', toolLayers: [plan, plan] }))).toBe(400);
        expect(acquireSandbox).toHaveBeenCalledTimes(1);
    });

    it("the org purge's cell leg answers how many of this replica's cells acknowledged", async () => {
        const purgeOrganizationData = jest.fn(async () => ({ cells: 2, purged: 1, pending: 1 }));
        const c = new InternalController({ purgeOrganizationData } as any);
        expect(await c.purgeCellData('org-a')).toEqual({ cells: 2, purged: 1, pending: 1 });
        expect(purgeOrganizationData).toHaveBeenCalledWith('org-a');
    });

    it("the org purge's stream leg answers how many stream files of the organization this hub removed", async () => {
        const purgeRunStreams = jest.fn(async () => 3);
        const c = new InternalController({ purgeRunStreams } as any);
        expect(await c.purgeRunStreams('org-a')).toEqual({ deleted: 3 });
        expect(purgeRunStreams).toHaveBeenCalledWith('org-a');
        expect(await status(c.purgeRunStreams(''))).toBe(400);
        expect(purgeRunStreams).toHaveBeenCalledTimes(1);
    });

    it('validates physical ticket bodies and rejects cross-cell redemption before the service', async () => {
        const ticket = {
            organizationId: 'org',
            kind: 'setup',
            key: 'key',
            generation: 1,
            ticketOwnerToken: STEP,
            ticketId: STEP,
            cellId: 'cell',
            sessionEpoch: STEP,
            expiresAt: '2030-01-01T00:00:00.000Z',
            members: [
                {
                    side: 'setup',
                    idempotencyKey: 'setup:key',
                    claimId: 'claim',
                },
            ],
        };
        const tickets = {
            redeem: jest.fn(async () => true),
            cancel: jest.fn(async () => {}),
            retargetSetup: jest.fn(async () => ({ ok: true })),
            reserve: jest.fn(async () => ({ status: 'reserved', ticket })),
        };
        const c = new InternalController({ tickets } as any);
        expect(
            await status(c.admissionRedeem('cell', { ...ticket, extra: true })),
        ).toBe(400);
        expect(await c.admissionRedeem('other', ticket)).toEqual({ ok: false });
        expect(tickets.redeem).not.toHaveBeenCalled();
        expect(await c.admissionRedeem('cell', ticket)).toEqual({ ok: true });
        expect(
            await c.admissionRetargetSetup('cell', {
                ticket,
                idempotencyKey: 'setup:key:learn-1',
            }),
        ).toEqual({ ok: true });
        expect(tickets.retargetSetup).toHaveBeenCalledWith(
            ticket,
            'setup:key:learn-1',
        );
        await c.admissionCancel('other', ticket);
        expect(tickets.cancel).not.toHaveBeenCalled();
        await c.admissionCancel('cell', ticket);
        expect(tickets.cancel).toHaveBeenCalledWith(ticket);
        expect(
            await status(c.admissionReserve('cell', { organizationId: 'org' })),
        ).toBe(400);
    });

    it('keeps cleanup pending on 503 with a fixed typed code for old workers', async () => {
        const tickets = { cancel: jest.fn(async () => { throw new MemberCleanupPendingError(); }) };
        const c = new InternalController({ tickets } as any);
        const ticket = { organizationId: 'org', kind: 'run', key: 'run', generation: 0, ticketOwnerToken: STEP, ticketId: STEP, cellId: 'cell', sessionEpoch: STEP, expiresAt: '2030-01-01T00:00:00.000Z', members: [{ side: 'base', idempotencyKey: 'key', claimId: 'claim' }] };
        const error = await c.admissionCancel('cell', ticket).catch(e => e);
        expect(error.getStatus()).toBe(503);
        expect(error.getResponse()).toEqual({ code: 'member_cleanup_pending', message: 'member_cleanup_pending' });
    });

    it('every claim route requires the tenant and passes it to the hub', async () => {
        const seen: unknown[] = [];
        const hub = { probe: async (ref: unknown) => (seen.push(ref), { code: 'lease_expired' }), release: async (ref: unknown) => void seen.push(ref) } as any;
        const c = new InternalController(hub);
        expect(await status(c.probe('c1', { probe, stepId: STEP }))).toBe(400);
        expect(await status(c.release('c1', {}))).toBe(400);
        await c.probe('c1', { organizationId: 'org-a', runId: 'run-1', probe, stepId: STEP });
        await c.release('c2', { organizationId: 'org-a', runId: null });
        expect(seen).toEqual([
            { claimId: 'c1', organizationId: 'org-a', runId: 'run-1' },
            { claimId: 'c2', organizationId: 'org-a', runId: null },
        ]);
    });

    // The worker sends the tenant on every claim call, the setup's bake too
    // (runId null): a bake route that refused it failed every setup's bake.
    it('the bake takes the tenant the worker sends, and only the bake fields go to the hub', async () => {
        const seen: unknown[] = [];
        const c = new InternalController({ bake: async (req: unknown) => (seen.push(req), { status: 'accepted' }) } as any);
        const body = { organizationId: 'org-a', runId: null, environmentId: 'env-1', recipeSha: 'sha256:abc', sha: 'a'.repeat(40) };
        expect(await c.bake('c1', body)).toEqual({ status: 'accepted' });
        expect(seen).toEqual([{ organizationId: 'org-a', environmentId: 'env-1', recipeSha: 'sha256:abc', sha: 'a'.repeat(40), claimId: 'c1' }]);
        expect(await status(c.bake('c1', { ...body, extra: 1 }))).toBe(400);
    });

    // The worker sends the environment's machine size with the pool: a strict body that refused it failed every sized pool.
    it('the pool target takes the environment machine size and refuses a malformed one', async () => {
        const seen: unknown[] = [];
        const c = new InternalController({ poolTarget: async (_cell: string, req: unknown) => (seen.push(req), { status: 'accepted' }) } as any);
        const body = { organizationId: 'org-a', environmentId: 'env-1', imageId: 'latest', size: 2, machineSize: { memoryMb: 16_384, cpus: 8 } };
        expect(await c.poolTarget('cell-a', body)).toEqual({ status: 'accepted' });
        expect(seen).toEqual([body]);
        expect(await status(c.poolTarget('cell-a', { ...body, machineSize: { memoryMb: 16_384 } }))).toBe(400);
    });

    it('the acquire takes the environment machine size and refuses one out of bounds', async () => {
        const seen: any[] = [];
        const c = new InternalController({ acquire: async (_cell: string, req: unknown) => (seen.push(req), { status: 'blocked', blockers: [] }) } as any);
        const body = {
            organizationId: 'org-a',
            environmentId: 'env-1',
            ref: { side: 'setup', sha: 'a'.repeat(40) },
            consumer: 'setup',
            idempotencyKey: 'setup:1',
            expose: [],
            repo: { provider: 'github', fullName: 'acme/shop', apiBase: 'https://api.github.com' },
            repoToken: 'tok',
        };
        await c.acquire('cell-a', { ...body, size: { memoryMb: 16_384, cpus: 8 } });
        await c.acquire('cell-a', body);
        expect(seen[0].size).toEqual({ memoryMb: 16_384, cpus: 8 });
        expect(seen[1].size).toBeUndefined();
        for (const size of [{ memoryMb: 0, cpus: 2 }, { memoryMb: 4_096, cpus: 1.5 }, { memoryMb: 4_096 }, { memoryMb: 4_096, cpus: 2, diskGb: 40 }]) {
            expect(await status(c.acquire('cell-a', { ...body, size }))).toBe(400);
        }
        expect(seen).toHaveLength(2);
    });

    it('the acquire takes a source object in place of the token, exactly one of them, per repository too', async () => {
        const seen: any[] = [];
        const c = new InternalController({ acquire: async (_cell: string, req: unknown) => (seen.push(req), { status: 'blocked', blockers: [] }) } as any);
        const base = {
            organizationId: 'org-a',
            environmentId: 'env-1',
            ref: { side: 'setup', sha: 'a'.repeat(40) },
            consumer: 'setup',
            idempotencyKey: 'setup:1',
            expose: [],
            repo: { provider: 'github', fullName: 'acme/shop', apiBase: 'https://api.github.com' },
        };
        const digest = { sha256: 'e'.repeat(64), size: 1234 };
        const source = { kind: 'hub', key: `sources/org-a/${'1'.repeat(32)}/${'a'.repeat(40)}.tar.gz`, ...digest };
        const member = { alias: 'billing', repo: { provider: 'github', fullName: 'acme/billing', apiBase: 'https://api.github.com' }, sha: 'c'.repeat(40) };
        await c.acquire('cell-a', { ...base, repoSource: source, repos: [{ ...member, repoSource: { kind: 'hub', key: `sources/org-a/${'2'.repeat(32)}/${'c'.repeat(40)}.tar.gz`, ...digest } }] });
        await c.acquire('cell-a', { ...base, repoToken: 'tok', repos: [{ ...member, repoToken: 'tok2' }] });
        expect(seen[0]).toMatchObject({ repoSource: source, repos: [{ alias: 'billing', repoSource: { kind: 'hub', ...digest } }] });
        expect(seen[1]).toMatchObject({ repoToken: 'tok' });
        expect(await status(c.acquire('cell-a', base))).toBe(400);
        expect(await status(c.acquire('cell-a', { ...base, repoToken: 'tok', repoSource: source }))).toBe(400);
        expect(await status(c.acquire('cell-a', { ...base, repoSource: { kind: 'forge', key: 'x', ...digest } }))).toBe(400);
        // The digest is required, well formed, and the size a positive integer within the relay's ceiling.
        const { sha256: _s, ...noDigest } = source;
        for (const bad of [noDigest, { ...source, sha256: 'E'.repeat(64) }, { ...source, sha256: 'e'.repeat(63) }, { ...source, size: 0 }, { ...source, size: 1.5 }, { ...source, size: 3 * 1024 ** 3 }, { kind: 'hub', key: source.key }]) {
            expect(await status(c.acquire('cell-a', { ...base, repoSource: bad }))).toBe(400);
            expect(await status(c.acquire('cell-a', { ...base, repoToken: 'tok', repos: [{ ...member, repoSource: bad }] }))).toBe(400);
        }
        expect(await status(c.acquire('cell-a', { ...base, repoToken: 'tok', repos: [member] }))).toBe(400);
        expect(await status(c.acquire('cell-a', { ...base, repoToken: 'tok', repos: [{ ...member, repoToken: 't', repoSource: source }] }))).toBe(400);
        expect(await status(c.acquire('cell-a', { ...base, repoToken: 'tok', repos: [{ ...member, alias: 'primary', repoSource: source }] }))).toBe(400);
        expect(seen).toHaveLength(2);
    });

    it('a claim of another tenant is 404 and a cell out of reach is 503', async () => {
        const c = new InternalController({
            probe: async () => Promise.reject(new ClaimScopeError('x')),
            release: async () => Promise.reject(new CellUnavailableError('cell-a')),
        } as any);
        expect(await status(c.probe('c1', { organizationId: 'org-b', probe, stepId: STEP }))).toBe(404);
        expect(await status(c.release('c1', { organizationId: 'org-a' }))).toBe(503);
    });

    it('the renew route takes the tenant and the consumer, and maps scope and reach like every claim route', async () => {
        const seen: unknown[] = [];
        const c = new InternalController({ renewLease: async (ref: unknown, consumer: string) => (seen.push([ref, consumer]), { status: 'gone' }) } as any);
        expect(await c.renew('c1', { organizationId: 'org-a', runId: 'run-1', consumer: 'runtime' })).toEqual({ status: 'gone' });
        expect(seen).toEqual([[{ claimId: 'c1', organizationId: 'org-a', runId: 'run-1' }, 'runtime']]);
        expect(await status(c.renew('c1', { organizationId: 'org-a' }))).toBe(400);
        expect(await status(c.renew('c1', { organizationId: 'org-a', consumer: 'forever' }))).toBe(400);
        expect(await status(c.renew('c1', { organizationId: 'org-a', consumer: 'runtime', leaseExpiresAt: '2099-01-01T00:00:00Z' }))).toBe(400);
        const refused = new InternalController({ renewLease: async () => Promise.reject(new ClaimScopeError('x')) } as any);
        expect(await status(refused.renew('c1', { organizationId: 'org-b', consumer: 'runtime' }))).toBe(404);
        const lost = new InternalController({ renewLease: async () => Promise.reject(new CellUnavailableError('cell-a')) } as any);
        expect(await status(lost.renew('c1', { organizationId: 'org-a', consumer: 'runtime' }))).toBe(503);
    });

    it('the upload route takes the tenant, a uuid step and checkout-relative files only, and maps scope like every claim route', async () => {
        const seen: unknown[] = [];
        const c = new InternalController({ upload: async (ref: unknown, req: unknown) => (seen.push([ref, req]), { ok: true }) } as any);
        const stepId = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b';
        const files = [{ path: 'fixtures/a.json', contentRef: 'ref-1', url: 'https://evidence.example/ref-1?exp=1&sig=s', mode: 0o644 }];
        expect(await c.upload('c1', { organizationId: 'org-a', runId: 'run-1', stepId, files })).toEqual({ ok: true });
        expect(seen).toEqual([[{ claimId: 'c1', organizationId: 'org-a', runId: 'run-1' }, { stepId, files }]]);
        expect(await status(c.upload('c1', { organizationId: 'org-a', stepId, files: [{ path: '../etc/passwd', contentRef: 'r', url: 'https://evidence.example/r?sig=s' }] }))).toBe(400);
        expect(await status(c.upload('c1', { organizationId: 'org-a', stepId: 'not-a-uuid', files }))).toBe(400);
        expect(await status(c.upload('c1', { stepId, files }))).toBe(400);
        const refused = new InternalController({ upload: async () => Promise.reject(new ClaimScopeError('x')) } as any);
        expect(await status(refused.upload('c1', { organizationId: 'org-b', stepId, files }))).toBe(404);
    });
});

