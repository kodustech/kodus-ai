import { parseHostPool } from '@libs/runtime/fleet/pool';

import { Agent37HostProvider } from './agent37-provider';

// The agent37 adapter against the real API. Skipped unless RUNTIME_AGENT37_LIVE_TEST=1 and RUNTIME_AGENT37_API_KEY is
// set. It creates one 4x16 VM from RUNTIME_AGENT37_LIVE_BASE (a cell base template, default kodus-cell-dev) with a fake
// bootstrap that enrolls nowhere, reads the quota, creates again (the same VM), lists it by installation, extends it,
// runs one command on it, and destroys it; a second destroy is fine. Billed by the minute: about a cent.
const live = process.env.RUNTIME_AGENT37_LIVE_TEST === '1' && !!process.env.RUNTIME_AGENT37_API_KEY;

(live ? describe : describe.skip)('agent37 live (opt-in, RUNTIME_AGENT37_LIVE_TEST=1)', () => {
    const installation = `live-${Date.now().toString(36)}`;
    const provider = new Agent37HostProvider({
        apiUrl: process.env.RUNTIME_AGENT37_API_URL || 'https://api.agent37.com',
        execUrl: process.env.RUNTIME_AGENT37_EXEC_URL || 'https://sandbox.agent37.app',
        instanceDomain: process.env.RUNTIME_AGENT37_INSTANCE_DOMAIN || 'agent37.app',
        apiKey: process.env.RUNTIME_AGENT37_API_KEY ?? '',
        installation,
    });
    const cls = parseHostPool({
        kind: 'HostPool',
        name: 'agent37-live',
        scope: 'kodus',
        provider: 'agent37',
        lifecycle: 'perRun',
        hostClass: { kind: 'HostClass', name: 'agent37-live', provider: 'agent37', agent37: { base: process.env.RUNTIME_AGENT37_LIVE_BASE || 'kodus-cell-dev', ttlSeconds: 900 } },
    }).hostClass;
    let providerId: string | undefined;

    afterAll(async () => {
        if (providerId) await provider.destroy(providerId);
    });

    it('creates a host idempotently, lists it, extends it, runs a command on it, destroys it, and a second destroy is fine', async () => {
        const quotas = await provider.quotas(cls);
        expect(quotas?.canStart).toBe(true);
        const req = {
            hostId: `${installation}-h1`,
            clientToken: `${installation}-h1`,
            cls,
            bootstrap: { hubUrl: 'https://hub.invalid:3410', hubCa: '-----BEGIN CERTIFICATE-----\nlive-test\n-----END CERTIFICATE-----\n', token: 'kcf_live-test-not-a-token' },
            tags: { installation, pool: 'agent37-live', host: `${installation}-h1` },
        };
        const a = await provider.create(req);
        providerId = a.providerId;
        expect(a.state).toBe('running');
        expect((await provider.create(req)).providerId).toBe(a.providerId);
        expect((await provider.list({ installation })).map((h) => h.providerId)).toEqual([a.providerId]);
        await provider.extend(a.providerId, 900);
        const r = await provider.exec(a.providerId, 'test -S /run/kodus-hostinit/control.sock && echo hostinit-up', { timeoutSeconds: 30 });
        expect(r).toMatchObject({ exitCode: 0, timedOut: false });
        expect(r.stdout.trim()).toBe('hostinit-up');
        const slow = await provider.exec(a.providerId, 'sleep 30', { timeoutSeconds: 2 });
        expect(slow.timedOut).toBe(true);
        await provider.destroy(a.providerId);
        await provider.destroy(a.providerId);
        expect(await provider.get(a.providerId)).toBeNull();
        providerId = undefined;
    }, 900_000);
});
