import { environmentPreviewIdFor, PREVIEW_REASONS, previewIdFor, type PreviewOpen } from '@libs/runtime/contracts/preview';
import type { AcquireRequest, Blocked, Claim, EnvironmentRuntime } from '@libs/runtime/environment';
import type { EnvironmentSetupRecord } from '@libs/runtime/run';

import { PreviewError, type PreviewHubPort, PreviewService } from './preview.service';
import { InMemoryPreviewStore } from '../../shared/persistence/testing';

// The worker side of preview URLs against an in-memory store, a fake hub and
// a fake environment: what it acquires, what it routes, and when it gives the
// claim back.

const T0 = Date.parse('2026-11-12T12:00:00Z');
const ORG = 'org-a';
const PREVIEW = previewIdFor(ORG, 'run-1', 'pr');

const open = (over: Partial<PreviewOpen> = {}): PreviewOpen => ({
    organizationId: ORG,
    previewId: PREVIEW,
    runId: 'run-1',
    environmentId: 'env-1',
    repositoryId: 'repo-1',
    repositoryFullName: 'acme/shop',
    side: 'pr',
    sha: 'b'.repeat(40),
    sealedRepoToken: 'sealed:v1:opaque',
    openedBy: 'user-1',
    ...over,
});

const setup = { organizationId: ORG, repositoryId: 'repo-1', state: 'active', imageId: 'img-1', expose: [{ service: 'db', port: 5432, kind: 'postgres' }, { service: 'web', port: 3000, kind: 'http' }] } as unknown as EnvironmentSetupRecord;

function harness(opts: { domain?: string; canaries?: boolean; setup?: EnvironmentSetupRecord; acquire?: () => Claim | Blocked | undefined; sleep?: (ms: number) => Promise<void> } = { domain: 'preview.example' }) {
    const record = opts.setup ?? setup;
    let now = T0;
    let labels = 0;
    const store = new InMemoryPreviewStore();
    const acquired: AcquireRequest[] = [];
    const released: string[] = [];
    const renewed: string[] = [];
    const routes: Array<{ claimId: string; previewId: string; target: unknown; until: string }> = [];
    const unroutes: string[] = [];
    const logs: Array<{ level: string; msg: string; fields: Record<string, unknown> }> = [];
    const claim = (req: AcquireRequest): Claim => ({
        claimId: `claim-${acquired.length}`,
        cellId: 'cell-1',
        cellOwner: 'kodus',
        leaseExpiresAt: new Date(now + 15 * 60_000).toISOString(),
        hardExpiresAt: new Date(now + 120 * 60_000).toISOString(),
        observer: { id: 'obs', state: 'ready' },
        manifest: { services: [], expose: setup.expose!, imageId: req.imageId ?? 'img-1', seedSha: 's' },
    });
    const env: EnvironmentRuntime = {
        acquire: async (req) => {
            acquired.push(req);
            return opts.acquire?.() ?? claim(req);
        },
        release: async (id) => void released.push(id),
        renew: async (id) => {
            renewed.push(id);
            return { status: 'renewed', leaseExpiresAt: new Date(now + 15 * 60_000).toISOString(), hardExpiresAt: new Date(T0 + 120 * 60_000).toISOString(), atCeiling: false };
        },
    } as unknown as EnvironmentRuntime;
    const hub: PreviewHubPort = {
        route: async (c, b) => {
            routes.push({ claimId: c.claimId, ...b });
            return true;
        },
        unroute: async (c) => void unroutes.push(c.claimId),
    };
    const service = new PreviewService({
        store,
        setups: { get: async (id) => (id === 'env-1' ? record : null) },
        environment: () => env,
        hub,
        isStopped: async () => false,
        ...(opts.domain ? { domain: opts.domain } : {}),
        now: () => new Date(now),
        ...(opts.sleep ? { sleep: async (ms: number) => ((now += ms), opts.sleep!(ms)) } : {}),
        // One random host per preview: the first is all q, the next r, and so on.
        hostLabel: (side) => `p-${'qrstuvwxyz'[labels++].repeat(26)}-${side}`,
        log: (level, msg, fields) => void logs.push({ level, msg, fields }),
        ...(opts.canaries ? { canaries: (id: string, start: number) => [{ slot: 'npmrc' as const, value: `npm_${id.slice(4, 12)}${start}` }] } : {}),
    });
    return { service, store, acquired, released, renewed, routes, unroutes, logs, advance: (ms: number) => (now += ms), at: () => now };
}

describe('PreviewService', () => {
    it('opens one side of a Run on its own preview claim and routes its http expose entry', async () => {
        const h = harness();
        const view = await h.service.open(open());
        await h.service.settle();
        expect(view).toMatchObject({ previewId: PREVIEW, host: `p-${'q'.repeat(26)}-pr.preview.example`, state: 'starting', withoutSecrets: true });
        expect(h.acquired).toEqual([expect.objectContaining({ consumer: 'preview', ref: { side: 'pr', sha: 'b'.repeat(40) }, idempotencyKey: `preview:${PREVIEW}:1` })]);
        expect(h.routes).toEqual([{ claimId: 'claim-1', previewId: PREVIEW, target: { service: 'web', port: 3000 }, until: new Date(T0 + 15 * 60_000).toISOString() }]);
        expect((await h.service.status({ organizationId: ORG, previewId: PREVIEW })).state).toBe('ready');
    });

    it.each<[string, Blocked]>([
        ['its machine', { status: 'blocked', blockers: [{ kind: 'resources', signature: 'no_capacity', message: 'its host is starting' }], capacity: {} }],
        ['its cell to come back', { status: 'blocked', blockers: [{ kind: 'platform', signature: 'cell_lost', message: 'the cell disconnected' }] }],
    ])('stopped while it waits for %s, it asks no more', async (_name, waiting) => {
        let stop: () => Promise<unknown> = async () => undefined;
        const h = harness({ domain: 'preview.example', acquire: () => waiting, sleep: async () => void (await stop()) });
        stop = () => h.service.stop({ organizationId: ORG, previewId: PREVIEW, actor: 'user-1' });
        await h.service.open(open());
        await h.service.settle();
        expect(h.acquired).toHaveLength(1);
        expect((await h.service.status({ organizationId: ORG, previewId: PREVIEW })).state).toBe('stopped');
        expect(h.logs.filter((l) => l.level !== 'info')).toEqual([]);
    });

    it("boots an authored recipe with Kody's build files from the setup, as a Run does", async () => {
        const files = [{ path: '.kodus/compose.yaml', content: 'services: {}\n' }];
        const recipe = { path: '.kodus/workspace.yaml', state: 'found', content: 'version: 1\n', digest: 'd1', files };
        const h = harness({ domain: 'preview.example', setup: { ...setup, recipe } as unknown as EnvironmentSetupRecord });
        await h.service.open(open());
        await h.service.settle();
        expect(h.acquired[0]?.recipe).toEqual({ path: '.kodus/workspace.yaml', content: 'version: 1\n', digest: 'd1', files });
        expect((await h.service.status({ organizationId: ORG, previewId: PREVIEW })).state).toBe('ready');
    });

    it('a second open answers the same preview and starts nothing more', async () => {
        const h = harness();
        await h.service.open(open());
        await h.service.settle();
        const again = await h.service.open(open());
        await h.service.settle();
        expect(again.state).toBe('ready');
        expect(h.acquired).toHaveLength(1);
    });

    it("refuses another org's preview as absent", async () => {
        const h = harness();
        await h.service.open(open());
        await h.service.settle();
        await expect(h.service.status({ organizationId: 'org-b', previewId: PREVIEW })).rejects.toMatchObject({ status: 404 });
        await expect(h.service.stop({ organizationId: 'org-b', previewId: PREVIEW })).rejects.toMatchObject({ status: 404 });
    });

    it('is off without a preview domain, and says what to set', async () => {
        const h = harness({});
        const e = await h.service.open(open()).catch((x) => x);
        expect(e).toBeInstanceOf(PreviewError);
        expect(e).toMatchObject({ status: 409, code: 'preview_off' });
        expect(e.message).toContain('RUNTIME_PREVIEW_DOMAIN');
    });

    it('stops after 15 idle minutes, then the next request wakes a new claim', async () => {
        const h = harness();
        await h.service.open(open());
        await h.service.settle();
        h.advance(14 * 60_000);
        expect((await h.service.tick()).slept).toBe(0);
        h.advance(60_000);
        expect((await h.service.tick()).slept).toBe(1);
        expect(h.unroutes).toEqual(['claim-1']);
        expect(h.released).toEqual(['claim-1']);
        expect((await h.service.status({ organizationId: ORG, previewId: PREVIEW })).state).toBe('sleeping');

        // The edge records a viewer's request on the sleeping preview.
        expect(await h.store.requestWake(PREVIEW, new Date(h.at()).toISOString())).toBe(true);
        expect((await h.service.tick()).woken).toBe(1);
        await h.service.settle();
        expect(h.acquired.map((a) => a.idempotencyKey)).toEqual([`preview:${PREVIEW}:1`, `preview:${PREVIEW}:2`]);
        // Each start names a machine of its own.
        expect(h.acquired.map((a) => a.previewStart)).toEqual([1, 2].map((start) => ({ previewId: PREVIEW, start })));
        expect((await h.service.status({ organizationId: ORG, previewId: PREVIEW })).state).toBe('ready');
        expect(h.store.audits.map((a) => a.action)).toEqual(['started', 'slept', 'woken']);
    });

    it('traffic keeps it awake: a lease about to end is renewed and the route declared to the new end', async () => {
        const h = harness();
        await h.service.open(open());
        await h.service.settle();
        h.advance(11 * 60_000);
        await h.store.recordActivity(PREVIEW, new Date(h.at()).toISOString());
        expect((await h.service.tick()).renewed).toBe(1);
        expect(h.renewed).toEqual(['claim-1']);
        expect(h.routes.at(-1)!.until).toBe(new Date(h.at() + 15 * 60_000).toISOString());
    });

    it('a wake after the open token is too old asks to open it again from Kodus', async () => {
        const h = harness();
        await h.service.open(open());
        await h.service.settle();
        h.advance(16 * 60_000);
        await h.service.tick();
        h.advance(40 * 60_000);
        await h.store.requestWake(PREVIEW, new Date(h.at()).toISOString());
        expect((await h.service.tick()).woken).toBe(0);
        expect(h.store.previews.get(PREVIEW)).toMatchObject({ state: 'sleeping', reason: 'reopen' });
        expect(h.acquired).toHaveLength(1);
        // Opening it again from Kodus brings a fresh token and starts it.
        await h.service.open(open());
        await h.service.settle();
        expect(h.acquired).toHaveLength(2);
    });

    it('stop gives the claim back and ends its sessions; the record ends after 1 day', async () => {
        const h = harness();
        await h.service.open(open());
        await h.service.settle();
        await h.store.createSession({ sessionHash: 'h', previewId: PREVIEW, organizationId: ORG, userId: 'user-1', createdAt: 'x', expiresAt: 'y' });
        expect((await h.service.stop({ organizationId: ORG, previewId: PREVIEW, actor: 'user-1' })).state).toBe('stopped');
        expect(h.released).toEqual(['claim-1']);
        expect(h.store.sessions.get('h')!.closedAt).toBeDefined();

        const other = harness();
        await other.service.open(open());
        await other.service.settle();
        // A minute short of a day the record still lives (the tick only sleeps the idle claim).
        other.advance(86_400_000 - 60_000);
        await other.service.tick();
        expect(other.store.previews.get(PREVIEW)!.state).not.toBe('expired');
        other.advance(60_000);
        await other.service.tick();
        expect((await other.service.status({ organizationId: ORG, previewId: PREVIEW })).state).toBe('expired');
        expect(other.store.audits.filter((a) => a.action === 'expired')).toEqual([expect.objectContaining({ reason: 'max_age' })]);
        await expect(other.service.open(open())).rejects.toMatchObject({ code: 'preview_expired' });
    });

    it('a status read just before an open renewed the record does not end it', async () => {
        const h = harness();
        await h.service.open(open());
        await h.service.settle();
        h.advance(86_400_000);
        const read = h.store.getPreview.bind(h.store);
        let raced = false;
        h.store.getPreview = async (org, id) => {
            const row = await read(org, id);
            if (!raced) {
                raced = true;
                h.store.previews.set(id, { ...row!, expiresAt: new Date(Date.parse(row!.expiresAt) + 30 * 86_400_000).toISOString() });
            }
            return row;
        };
        expect((await h.service.status({ organizationId: ORG, previewId: PREVIEW })).state).toBe('ready');
        expect(h.store.previews.get(PREVIEW)!.state).toBe('ready');
        expect(h.released).toEqual([]);
    });

    it('a record that ends at its day while it still holds a machine gives the machine back, once', async () => {
        const h = harness();
        await h.service.open(open());
        await h.service.settle();
        expect(h.store.previews.get(PREVIEW)).toMatchObject({ state: 'ready', claimId: 'claim-1' });
        h.advance(86_400_000);
        expect((await h.service.status({ organizationId: ORG, previewId: PREVIEW })).state).toBe('expired');
        await h.service.status({ organizationId: ORG, previewId: PREVIEW });
        await h.service.tick();
        expect(h.unroutes).toEqual(['claim-1']);
        expect(h.released).toEqual(['claim-1']);
        expect(h.store.audits.filter((a) => a.action === 'expired')).toEqual([expect.objectContaining({ reason: 'max_age' })]);
    });

    describe('kept while the pull request is open', () => {
        const DAY = 86_400_000;
        const kept = (over: Partial<PreviewOpen> = {}) => open({ prNumber: 7, policy: { idleMinutes: 15, ceilingMinutes: 120, secrets: false, forkPullRequest: false, whilePullRequestOpen: true }, ...over });
        const opened = async (over: Partial<PreviewOpen> = {}) => {
            const h = harness();
            await h.service.open(kept(over));
            await h.service.settle();
            return h;
        };
        const state = (h: ReturnType<typeof harness>) => h.store.previews.get(PREVIEW)!.state;

        it('sleeps when idle, outlives its first day, and boots the same address again when opened days later', async () => {
            const h = await opened();
            const host = h.store.previews.get(PREVIEW)!.host;
            h.advance(16 * 60_000);
            await h.service.tick();
            expect(state(h)).toBe('sleeping');
            expect(h.released).toEqual(['claim-1']);
            h.advance(5 * DAY);
            await h.service.tick();
            expect(state(h)).toBe('sleeping');
            const again = await h.service.open(kept());
            await h.service.settle();
            expect(again.host).toBe(host);
            expect(state(h)).toBe('ready');
            expect(h.acquired).toHaveLength(2);
        });

        it('every open counts the 30 days again, and one nobody opens for 30 days ends', async () => {
            const h = await opened();
            h.advance(20 * DAY);
            await h.service.tick();
            await h.service.open(kept());
            await h.service.settle();
            h.advance(20 * DAY);
            await h.service.tick();
            expect(state(h)).toBe('sleeping');
            h.advance(10 * DAY);
            await h.service.tick();
            expect(h.store.previews.get(PREVIEW)).toMatchObject({ state: 'expired', reason: PREVIEW_REASONS.record });
        });

        it('ends when the pull request closes and when a newer Run starts, however long it was kept', async () => {
            for (const why of ['pr_closed', 'newer_run'] as const) {
                const h = await opened();
                h.advance(4 * DAY);
                await h.service.tick();
                expect(await h.service.expirePullRequest({ organizationId: ORG, repositoryId: 'repo-1', prNumber: 7, ...(why === 'newer_run' ? { keepRunId: 'run-2' } : {}), why })).toBe(1);
                expect(state(h)).toBe('expired');
                if (why === 'pr_closed') await expect(h.service.open(kept())).rejects.toMatchObject({ code: 'preview_expired' });
            }
        });

        it('opens again when the newer Run that ended it was cancelled: the API asks for it only while no later Run stands', async () => {
            const h = await opened();
            await h.service.expirePullRequest({ organizationId: ORG, repositoryId: 'repo-1', prNumber: 7, keepRunId: 'run-2', why: 'newer_run' });
            await expect(h.service.open(open({ prNumber: 7 }))).rejects.toMatchObject({ code: 'preview_expired', message: PREVIEW_REASONS.newerRun });
            await h.service.open(kept());
            await h.service.settle();
            expect(state(h)).toBe('ready');
        });

        it('opens again after its record ended by age, whether nobody opened it for 30 days or the option came later', async () => {
            const h = harness();
            await h.service.open(open({ prNumber: 7 }));
            await h.service.settle();
            h.advance(2 * DAY);
            await h.service.tick();
            expect(state(h)).toBe('expired');
            await expect(h.service.open(open({ prNumber: 7 }))).rejects.toMatchObject({ code: 'preview_expired' });
            await h.service.open(kept());
            await h.service.settle();
            expect(state(h)).toBe('ready');
            h.advance(31 * DAY);
            await h.service.tick();
            expect(state(h)).toBe('expired');
            await h.service.open(kept());
            await h.service.settle();
            expect(state(h)).toBe('ready');
        });

        it('a tick that read the row before an open does not end the preview that open kept', async () => {
            const h = await opened();
            h.advance(16 * 60_000);
            await h.service.tick();
            h.advance(31 * DAY);
            const list = h.store.listDuePreviews.bind(h.store);
            h.store.listDuePreviews = async (...a) => {
                const rows = await list(...a);
                await h.service.open(kept());
                return rows;
            };
            const out = await h.service.tick();
            await h.service.settle();
            expect(out.expired).toBe(0);
            expect(state(h)).toBe('ready');
        });

        it('a tick that read a blocked row before an open does not take the new token of that open', async () => {
            const h = await opened();
            await h.store.updatePreview(ORG, PREVIEW, { state: 'blocked' });
            h.advance(51 * 60_000);
            const list = h.store.listDuePreviews.bind(h.store);
            h.store.listDuePreviews = async (...a) => {
                const rows = await list(...a);
                await h.store.updatePreview(ORG, PREVIEW, { sealedRepoToken: 'sealed:v1:new', tokenSealedAt: a[1].now });
                return rows;
            };
            await h.service.tick();
            expect(h.store.previews.get(PREVIEW)).toMatchObject({ state: 'blocked', sealedRepoToken: 'sealed:v1:new' });
        });

        it('an open that a close overtook answers that the preview ended, and leaves no secret on it', async () => {
            const h = await opened();
            const get = h.store.getPreview.bind(h.store);
            h.store.getPreview = async (...a) => {
                const row = await get(...a);
                h.store.getPreview = get;
                await h.service.expirePullRequest({ organizationId: ORG, repositoryId: 'repo-1', prNumber: 7, why: 'pr_closed' });
                return row;
            };
            await expect(h.service.open(kept())).rejects.toMatchObject({ code: 'preview_expired', message: PREVIEW_REASONS.prClosed });
            expect(state(h)).toBe('expired');
            expect(h.store.previews.get(PREVIEW)).not.toHaveProperty('sealedRepoToken');
        });

        it('an owner turning the option off gives the next open the one-day record back', async () => {
            const h = await opened();
            h.advance(3 * DAY);
            await h.service.tick();
            await expect(h.service.open(open({ prNumber: 7 }))).rejects.toMatchObject({ code: 'preview_expired' });
            expect(state(h)).toBe('expired');
            expect(h.acquired).toHaveLength(1);
        });

        it("an environment's own preview has no pull request, so it keeps the one-day record", async () => {
            const id = environmentPreviewIdFor(ORG, 'env-1', 'c'.repeat(40));
            const h = harness();
            await h.service.open(kept({ previewId: id, runId: undefined, prNumber: undefined, side: 'base', sha: 'c'.repeat(40) }));
            await h.service.settle();
            h.advance(DAY);
            await h.service.tick();
            expect(h.store.previews.get(id)!.state).toBe('expired');
        });

        it('a sleeping preview keeps no download token or app secret once a wake can no longer use them', async () => {
            const h = await opened({ policy: { idleMinutes: 15, ceilingMinutes: 120, secrets: true, forkPullRequest: false, whilePullRequestOpen: true }, appBindings: { API_KEY: 'sealed:v1:app' } });
            h.advance(16 * 60_000);
            await h.service.tick();
            expect(h.store.previews.get(PREVIEW)!.sealedRepoToken).toBeDefined();
            h.advance(40 * 60_000);
            await h.service.tick();
            const row = h.store.previews.get(PREVIEW)!;
            expect(row).toMatchObject({ state: 'sleeping', reason: 'reopen' });
            expect(row.sealedRepoToken).toBeUndefined();
            expect(row.appBindings).toBeUndefined();
        });

        it('a preview a security event stopped does not start again from its link', async () => {
            const h = await opened();
            h.store.violations.set('claim-1', { organizationId: ORG, signature: 'canary' });
            await h.service.tick();
            await expect(h.service.open(kept())).rejects.toMatchObject({ status: 409, message: PREVIEW_REASONS.security });
            await h.service.settle();
            expect(h.acquired).toHaveLength(1);
        });

        it('hundreds of sleeping previews do not keep a tick from the ones in use', async () => {
            const h = await opened();
            const used = h.store.previews.get(PREVIEW)!;
            for (let i = 0; i < 250; i++) {
                const id = previewIdFor('org-b', `run-${i}`, 'pr');
                h.store.previews.set(id, { ...used, organizationId: 'org-b', previewId: id, host: `h${i}`, state: 'sleeping', claimId: undefined, sealedRepoToken: undefined, appBindings: undefined, updatedAt: new Date(T0 - DAY).toISOString(), expiresAt: new Date(T0 + 30 * DAY).toISOString() });
            }
            h.advance(16 * 60_000);
            expect((await h.service.tick()).slept).toBe(1);
        });
    });

    describe('phase 2', () => {
        const withPolicy = (policy: NonNullable<PreviewOpen['policy']>, over: Partial<PreviewOpen> = {}) => open({ policy, ...over });
        const POLICY = { idleMinutes: 15, ceilingMinutes: 120, secrets: false, forkPullRequest: false };

        it("sleeps after the org's idle timeout and at the org's ceiling, not the defaults", async () => {
            const h = harness();
            await h.service.open(withPolicy({ ...POLICY, idleMinutes: 5 }));
            await h.service.settle();
            h.advance(5 * 60_000);
            expect((await h.service.tick()).slept).toBe(1);

            const c = harness();
            await c.service.open(withPolicy({ ...POLICY, ceilingMinutes: 30 }));
            await c.service.settle();
            // Used all along: traffic every few minutes, yet one start ends at its 30 minutes.
            for (let m = 0; m < 6; m++) {
                c.advance(5 * 60_000);
                await c.store.recordActivity(PREVIEW, new Date(c.at()).toISOString());
                await c.service.tick();
            }
            expect(c.store.previews.get(PREVIEW)!.state).toBe('sleeping');
            expect(c.store.audits.at(-1)).toMatchObject({ action: 'slept', reason: 'ceiling' });
        });

        it("refuses an open past the org's monthly cap, and blocks a wake past it with the reason", async () => {
            const h = harness();
            const month = '2026-11-01T00:00:00.000Z';
            const claim = (minutes: number) => ({ claimId: `old-${minutes}`, cellId: 'c', side: 'pr', state: 'released', driver: null, bootMb: null, readyMb: null, allocatableMb: null, admittedAt: month, readyAt: month, releasedAt: new Date(Date.parse(month) + minutes * 60_000).toISOString(), stateChangedAt: null, hardExpiresAt: null, organizationId: ORG, consumer: 'preview', createdAt: month });
            h.store.claims.push(claim(90));
            await expect(h.service.open(withPolicy({ ...POLICY, monthlyMachineMinutes: 60 }))).rejects.toMatchObject({ status: 409, code: 'preview_cap' });
            expect(h.acquired).toHaveLength(0);
            // Under the cap it opens; once the month's time is used up, the next wake boots nothing.
            h.store.claims.length = 0;
            await h.service.open(withPolicy({ ...POLICY, monthlyMachineMinutes: 60 }));
            await h.service.settle();
            h.advance(16 * 60_000);
            await h.service.tick();
            h.store.claims.push(claim(61));
            await h.store.requestWake(PREVIEW, new Date(h.at()).toISOString());
            expect((await h.service.tick()).woken).toBe(0);
            expect(h.store.previews.get(PREVIEW)).toMatchObject({ state: 'blocked', reason: PREVIEW_REASONS.cap });
            expect(h.acquired).toHaveLength(1);
        });

        it('boots a fork\'s PR side without approved hosts or secrets, and an environment set to "same as the Run" with them', async () => {
            const h = harness({ domain: 'preview.example', canaries: true });
            await h.service.open(withPolicy({ ...POLICY, secrets: true, forkPullRequest: true }));
            await h.service.settle();
            expect(h.acquired[0]).toMatchObject({ forkPullRequest: true });
            expect(h.acquired[0]).not.toHaveProperty('previewSecrets');
            expect((await h.service.status({ organizationId: ORG, previewId: PREVIEW })).withoutSecrets).toBe(true);

            const base = previewIdFor(ORG, 'run-1', 'base');
            await h.service.open(withPolicy({ ...POLICY, secrets: true, forkPullRequest: true }, { previewId: base, side: 'base', sha: 'a'.repeat(40) }));
            await h.service.settle();
            expect(h.acquired[1]).toMatchObject({ previewSecrets: true });
            expect(h.acquired[1]).not.toHaveProperty('forkPullRequest');
            expect((await h.service.status({ organizationId: ORG, previewId: base })).withoutSecrets).toBe(false);
            // Each start plants its own decoys.
            expect(h.acquired.map((a) => a.canaries?.length)).toEqual([1, 1]);
        });

        it('a security event on the preview claim stops it and ends its sessions; the machines stay as evidence', async () => {
            const h = harness();
            await h.service.open(open());
            await h.service.settle();
            await h.store.createSession({ sessionHash: 'h', previewId: PREVIEW, organizationId: ORG, userId: 'user-1', createdAt: 'x', expiresAt: 'y' });
            // Another org's blocker on the same claim id is not this preview's.
            h.store.violations.set('claim-1', { organizationId: 'org-b', signature: 'canary_egress' });
            await h.service.tick();
            expect(h.store.previews.get(PREVIEW)!.state).toBe('ready');
            h.store.violations.set('claim-1', { organizationId: ORG, signature: 'canary_egress' });
            await h.service.tick();
            expect(h.store.previews.get(PREVIEW)).toMatchObject({ state: 'stopped', reason: PREVIEW_REASONS.security });
            expect(h.store.sessions.get('h')!.closedAt).toBeDefined();
            expect(h.unroutes).toEqual(['claim-1']);
            expect(h.released).toEqual([]);
            expect(h.store.audits.at(-1)).toMatchObject({ action: 'stopped', reason: 'security_event' });
            // A stopped-by-security preview is not woken by a viewer.
            expect(await h.store.requestWake(PREVIEW, new Date(h.at()).toISOString())).toBe(false);
        });

        it('a security read that fails is logged as an error, not taken as no violation in silence, and the tick goes on', async () => {
            const h = harness();
            await h.service.open(open());
            await h.service.settle();
            h.store.securityViolations = async () => Promise.reject(Object.assign(new Error('db down'), { code: 'ECONNRESET' }));
            h.advance(15 * 60_000);
            expect((await h.service.tick()).slept).toBe(1);
            expect(h.logs).toContainEqual({ level: 'error', msg: 'preview.security_read_failed', fields: { claims: 1, error: { kind: 'network', code: 'ECONNRESET' } } });
        });

        it("a newer Run of the pull request ends the older Runs' previews, and its closing ends every one", async () => {
            const h = harness();
            await h.service.open(open({ prNumber: 7 }));
            const second = previewIdFor(ORG, 'run-2', 'pr');
            await h.service.open(open({ prNumber: 7, previewId: second, runId: 'run-2' }));
            const otherPr = previewIdFor(ORG, 'run-3', 'pr');
            await h.service.open(open({ prNumber: 8, previewId: otherPr, runId: 'run-3' }));
            await h.service.settle();
            expect(await h.service.expirePullRequest({ organizationId: ORG, repositoryId: 'repo-1', prNumber: 7, keepRunId: 'run-2', why: 'newer_run' })).toBe(1);
            expect(h.store.previews.get(PREVIEW)).toMatchObject({ state: 'expired', reason: PREVIEW_REASONS.newerRun });
            expect(h.store.previews.get(second)!.state).toBe('ready');
            // Another org's pull request of the same number is not touched.
            expect(await h.service.expirePullRequest({ organizationId: 'org-b', repositoryId: 'repo-1', prNumber: 7, why: 'pr_closed' })).toBe(0);
            expect(await h.service.expirePullRequest({ organizationId: ORG, repositoryId: 'repo-1', prNumber: 7, why: 'pr_closed' })).toBe(1);
            expect(h.store.previews.get(second)).toMatchObject({ state: 'expired', reason: PREVIEW_REASONS.prClosed });
            expect(h.store.previews.get(otherPr)!.state).toBe('ready');
            expect(h.released).toEqual(['claim-1', 'claim-2']);
            // The routes come off the cells, and each end is one audit row with its cause.
            expect(h.unroutes).toEqual(['claim-1', 'claim-2']);
            expect(h.store.audits.filter((a) => a.action === 'expired')).toEqual([
                expect.objectContaining({ previewId: PREVIEW, runId: 'run-1', reason: 'newer_run' }),
                expect.objectContaining({ previewId: second, runId: 'run-2', reason: 'pr_closed' }),
            ]);
            // Idempotent: a redelivered close or a second newer Run ends nothing more and writes no row.
            expect(await h.service.expirePullRequest({ organizationId: ORG, repositoryId: 'repo-1', prNumber: 7, why: 'pr_closed' })).toBe(0);
            expect(await h.service.expirePullRequest({ organizationId: ORG, repositoryId: 'repo-1', prNumber: 7, keepRunId: 'run-9', why: 'newer_run' })).toBe(0);
            expect(h.store.audits.filter((a) => a.action === 'expired')).toHaveLength(2);
            expect(h.released).toEqual(['claim-1', 'claim-2']);
        });

        it("a newer Run of one environment leaves the previews of the pull request's other environments", async () => {
            const h = harness();
            await h.service.open(open({ prNumber: 7, environmentId: 'env-1' }));
            const other = previewIdFor(ORG, 'run-2', 'pr');
            await h.service.open(open({ prNumber: 7, previewId: other, runId: 'run-2', environmentId: 'env-2' }));
            await h.service.settle();
            expect(await h.service.expirePullRequest({ organizationId: ORG, repositoryId: 'repo-1', prNumber: 7, environmentId: 'env-2', keepRunId: 'run-3', why: 'newer_run' })).toBe(1);
            expect(h.store.previews.get(PREVIEW)!.state).toBe('ready');
            expect(h.store.previews.get(other)).toMatchObject({ state: 'expired', reason: PREVIEW_REASONS.newerRun });
        });

        it("an environment's preview of a newer bake ends the older one", async () => {
            const h = harness();
            const first = environmentPreviewIdFor(ORG, 'env-1', 'a'.repeat(40));
            await h.service.open(open({ previewId: first, runId: undefined, side: 'base', sha: 'a'.repeat(40) }));
            await h.service.settle();
            const next = environmentPreviewIdFor(ORG, 'env-1', 'c'.repeat(40));
            const view = await h.service.open(open({ previewId: next, runId: undefined, side: 'base', sha: 'c'.repeat(40) }));
            await h.service.settle();
            expect(view).not.toHaveProperty('runId');
            expect(h.store.previews.get(first)).toMatchObject({ state: 'expired', reason: PREVIEW_REASONS.newerSetup });
            expect(h.store.previews.get(next)!.state).toBe('ready');
            expect(h.store.audits.filter((a) => a.action === 'expired')).toEqual([expect.objectContaining({ previewId: first, reason: 'newer_setup' })]);
            expect(h.released).toEqual(['claim-1']);
        });
    });
});
