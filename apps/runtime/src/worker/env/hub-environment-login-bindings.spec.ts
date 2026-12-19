import { devSealKey } from '../../testing/dev-seal-key';
import { SealedSecretOpener } from '../secrets/sealed-tokens';
import { HubClient, HubEnvironmentClient } from './hub-environment-runtime';

const secrets = new SealedSecretOpener(devSealKey());
const sealFor = (consumer: string, destination: string, runId = 'run-1') =>
    secrets.seal(JSON.stringify({ organizationId: 'org-a', environmentId: 'env-1', consumer, destination, ref: '3f1c2b7e-1d2a-4c3b-8a9d-0e1f2a3b4c5d', version: 1 }), runId);
const make = (logins: Record<string, { email: string; reference: string }>) =>
    new HubEnvironmentClient(
        new HubClient({ cellDirectory: {} as never, hubBaseUrl: 'https://hub', postImpl: (async () => ({ status: 200, text: '{}' })) as never }),
        secrets,
        { correlationId: 'c', organizationId: 'org-a', runId: 'run-1', repo: {} as never, sealedRepoToken: secrets.seal('x', 'run-1'), tokenBinding: 'run-1', imageId: 'img', expose: [], bindings: { logins } } as never,
    );
const req = (over: Record<string, unknown>) => ({ organizationId: 'org-a', environmentId: 'env-1', consumer: 'runtime', ref: { side: 'base' }, ...over }) as never;
const bindingsOf = (c: HubEnvironmentClient, r: unknown) => (c as unknown as { bindingsOf(r: unknown): Array<Record<string, unknown>> }).bindingsOf(r);

describe('login bindings of a claim', () => {
    const logins = { admin: { email: 'a@example.test', reference: sealFor('login', 'admin') } };
    it('adds a login row (role, email, sealed ref) on both sides of a runtime claim', () => {
        for (const side of ['base', 'pr'])
            expect(bindingsOf(make(logins), req({ ref: { side } }))).toEqual([{ consumer: 'login', name: 'admin', ref: '3f1c2b7e-1d2a-4c3b-8a9d-0e1f2a3b4c5d', version: 1, email: 'a@example.test' }]);
    });
    it('adds none for setup, a fork PR side or a suite claim', () => {
        const c = make(logins);
        expect(bindingsOf(c, req({ ref: { side: 'setup' } }))).toEqual([]);
        expect(bindingsOf(c, req({ forkPullRequest: true }))).toEqual([]);
        expect(bindingsOf(c, req({ consumer: 'suite' }))).toEqual([]);
    });
    it('refuses a reference sealed for another consumer or role', () => {
        expect(() => bindingsOf(make({ admin: { email: 'a@example.test', reference: sealFor('suite', 'admin') } }), req({}))).toThrow(/does not match/);
        expect(() => bindingsOf(make({ admin: { email: 'a@example.test', reference: sealFor('login', 'other') } }), req({}))).toThrow(/does not match/);
    });
});
