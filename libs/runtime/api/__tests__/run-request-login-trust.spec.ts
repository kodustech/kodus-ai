import { EnvironmentBindingInputs } from '../application/environment-binding-inputs.service';
import { RuntimeRunRequestBuilder } from '../application/run-request-builder.service';
import type { PullRequestHead } from '../domain/ports';
import { BASE_SHA, ORG, REPO, SHA, TEAM, clock, config } from './fixtures';

jest.mock('../application/secret-sealer', () => ({ sealForRuntime: (_c: unknown, body: string) => `sealed:v1:${body}` }));

// An environment test account is delivered only to a Run whose PR side runs code the org reviewed: a fork's and a bot's Run request carries no login binding (an external finding's is covered by environment-binding-inputs.logins.spec.ts).

const account = { id: 'a', version: 1, role: 'admin', method: 'email_password', email: 'a@example.test', loginUrl: '/login', secretRef: 'ref-1', secretVersion: 1, variableId: null, emailEnv: null, passwordEnv: null, tokenEnv: null, header: null, scheme: null, service: null, loginCommand: null };
const env = { environmentId: 'env-1', organizationId: ORG, teamId: TEAM, repositoryId: REPO, repositoryName: 'acme/shop' };

const builder = () => {
    const bindings = new EnvironmentBindingInputs({ list: async () => ({ variables: [], accounts: [account] }) } as never, { sealKey: 'k' } as never);
    return new RuntimeRunRequestBuilder(
        { getPullRequestDiff: async () => ({ files: [], truncated: false }) } as any,
        { issue: async () => 'fixture-token' },
        { get: async () => ({ ...env, imageId: 'image-1', expose: [] }) },
        config(),
        clock,
        undefined, undefined, undefined, undefined, undefined, undefined,
        bindings,
    );
};
const head = (patch: Partial<PullRequestHead>): PullRequestHead => ({ headSha: SHA, baseSha: BASE_SHA, fork: false, ...patch });

describe('the Run request carries a login binding only for a trusted PR', () => {
    it('a same-repository PR by a person: the login is delivered', async () => {
        const requested = await builder().build({ env, prNumber: 7, head: head({ authorLogin: 'dev' }), trigger: 'pull_request' });
        expect(requested.configuredLogins).toHaveProperty('admin');
        expect(JSON.stringify(requested.configuredLogins)).not.toMatch(/password/i);
        // The email stays in the vault for the cell to read: nothing of the Run request (worker, workflow input, queue) holds it.
        expect(JSON.stringify(requested)).not.toContain('a@example.test');
    });
    it.each([
        ['a fork', { fork: true }],
        ['a bot author flagged by the host', { authorIsBot: true }],
        ['a bot author by login (Dependabot)', { authorLogin: 'dependabot[bot]' }],
        ['a bot author by login (Renovate)', { authorLogin: 'renovate[bot]' }],
    ])('%s: no login binding', async (_name, patch) => {
        const requested = await builder().build({ env, prNumber: 7, head: head(patch as Partial<PullRequestHead>), trigger: 'pull_request' });
        expect(requested.configuredLogins).toBeUndefined();
        expect(JSON.stringify(requested)).not.toContain('a@example.test');
    });
});
