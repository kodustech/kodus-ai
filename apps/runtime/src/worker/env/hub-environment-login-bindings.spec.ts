import { devSealKey } from '../../testing/dev-seal-key';
import { SealedSecretOpener } from '../secrets/sealed-tokens';
import { HubClient, HubEnvironmentClient } from './hub-environment-runtime';

const secrets = new SealedSecretOpener(devSealKey());
const EMAIL_REF = '7a1c2b7e-1d2a-5c3b-8a9d-0e1f2a3b4c5e';
const sealFor = (consumer: string, destination: string, runId = 'run-1', ref = '3f1c2b7e-1d2a-4c3b-8a9d-0e1f2a3b4c5d') =>
    secrets.seal(JSON.stringify({ organizationId: 'org-a', environmentId: 'env-1', consumer, destination, ref, version: 1 }), runId);
const emailSeal = (destination = 'admin.email') => sealFor('login', destination, 'run-1', EMAIL_REF);
const make = (logins: Record<string, { reference: string; emailReference: string }>) =>
    new HubEnvironmentClient(
        new HubClient({ cellDirectory: {} as never, hubBaseUrl: 'https://hub', postImpl: (async () => ({ status: 200, text: '{}' })) as never }),
        secrets,
        { correlationId: 'c', organizationId: 'org-a', runId: 'run-1', repo: {} as never, sealedRepoToken: secrets.seal('x', 'run-1'), tokenBinding: 'run-1', imageId: 'img', expose: [], bindings: { logins } } as never,
    );
const req = (over: Record<string, unknown>) => ({ organizationId: 'org-a', environmentId: 'env-1', consumer: 'runtime', ref: { side: 'base' }, ...over }) as never;
const bindingsOf = (c: HubEnvironmentClient, r: unknown) => (c as unknown as { bindingsOf(r: unknown): Array<Record<string, unknown>> }).bindingsOf(r);

describe('login bindings of a claim', () => {
    const logins = { admin: { reference: sealFor('login', 'admin'), emailReference: emailSeal() } };
    it('adds a login row (role, sealed refs of the password and of the email entry) on both sides of a runtime claim', () => {
        for (const side of ['base', 'pr']) {
            const rows = bindingsOf(make(logins), req({ ref: { side } }));
            expect(rows).toEqual([{ consumer: 'login', name: 'admin', ref: '3f1c2b7e-1d2a-4c3b-8a9d-0e1f2a3b4c5d', version: 1, emailRef: EMAIL_REF }]);
            // The email is read by the cell from the vault: the frame's binding has no email, only a reference.
            expect(JSON.stringify(rows)).not.toContain('@');
            expect(rows[0]).not.toHaveProperty('email');
        }
    });
    it('adds none for setup, a fork PR side or a suite claim', () => {
        const c = make(logins);
        expect(bindingsOf(c, req({ ref: { side: 'setup' } }))).toEqual([]);
        expect(bindingsOf(c, req({ forkPullRequest: true }))).toEqual([]);
        expect(bindingsOf(c, req({ consumer: 'suite' }))).toEqual([]);
    });
    it('refuses a reference sealed for another consumer or role', () => {
        expect(() => bindingsOf(make({ admin: { reference: sealFor('suite', 'admin'), emailReference: emailSeal() } }), req({}))).toThrow(/does not match/);
        expect(() => bindingsOf(make({ admin: { reference: sealFor('login', 'other'), emailReference: emailSeal() } }), req({}))).toThrow(/does not match/);
        expect(() => bindingsOf(make({ admin: { reference: sealFor('login', 'admin'), emailReference: emailSeal('admin') } }), req({}))).toThrow(/does not match/);
        expect(() => bindingsOf(make({ admin: { reference: sealFor('login', 'admin'), emailReference: emailSeal('other.email') } }), req({}))).toThrow(/does not match/);
    });
});

describe('a claim whose app holds a secret', () => {
    const acquired = async (bindings: Record<string, unknown>, over: Record<string, unknown> = {}) => {
        const c = make({});
        const inner = c as unknown as { run: { bindings: unknown }; acquireUntyped: () => Promise<unknown> };
        inner.run.bindings = bindings;
        inner.acquireUntyped = async () => ({ claimId: 'c1' });
        return (await c.acquire(req(over))) as unknown as Record<string, unknown>;
    };
    const app = { API_KEY: sealFor('app', 'API_KEY') };

    it('says so on both sides, and not for a login, an environment without secrets or a fork PR side that gets none', async () => {
        expect(await acquired({ app })).toMatchObject({ holdsAppSecret: true });
        expect(await acquired({ app }, { ref: { side: 'pr' } })).toMatchObject({ holdsAppSecret: true });
        expect(await acquired({ logins: { admin: { reference: sealFor('login', 'admin'), emailReference: emailSeal() } } })).not.toHaveProperty('holdsAppSecret');
        expect(await acquired({})).not.toHaveProperty('holdsAppSecret');
        expect(await acquired({ app }, { ref: { side: 'pr' }, forkPullRequest: true })).not.toHaveProperty('holdsAppSecret');
    });
    // The cell's own rule (onlyLoginBindings): a look at a page is refused on a claim that holds any credential but a login's.
    it('says that its looks are refused for any credential but a login', async () => {
        const logins = { admin: { reference: sealFor('login', 'admin'), emailReference: emailSeal() } };
        const roles = { api: { reference: secrets.seal(JSON.stringify({ organizationId: 'org-a', environmentId: 'env-1', consumer: 'probe', destination: 'api', ref: '3f1c2b7e-1d2a-4c3b-8a9d-0e1f2a3b4c5d', version: 1, header: 'authorization' }), 'run-1'), header: 'authorization' } };
        expect(await acquired({ app, logins })).toMatchObject({ refusesLooks: true });
        const probe = await acquired({ roles, logins });
        expect(probe).toMatchObject({ refusesLooks: true });
        expect(probe).not.toHaveProperty('holdsAppSecret');
        expect(await acquired({ logins })).not.toHaveProperty('refusesLooks');
        expect(await acquired({})).not.toHaveProperty('refusesLooks');
    });
});
