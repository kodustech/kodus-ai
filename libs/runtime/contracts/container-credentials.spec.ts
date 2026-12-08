import { inspect } from 'util';

import { containerCredentials, containerCredentialsUrl, instanceRoleCredentials } from './container-credentials';

const NOW = new Date('2026-12-08T12:00:00Z');
const SECRET = 'not-a-real-role-secret-0000000000000000000';
const TOKEN = 'not-a-real-session-token';
const answer = (over: Record<string, unknown> = {}) =>
    new Response(JSON.stringify({ AccessKeyId: 'ASIAROLE', SecretAccessKey: SECRET, Token: TOKEN, Expiration: new Date(NOW.getTime() + 6 * 3600_000).toISOString(), ...over }), { status: 200 });

describe('containerCredentialsUrl', () => {
    it('reads the ECS relative URI on the task metadata address', () => {
        expect(containerCredentialsUrl({ AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '/v2/credentials/abc' })).toBe('http://169.254.170.2/v2/credentials/abc');
    });

    it('takes a full URI only on the container credential or loopback addresses', () => {
        expect(containerCredentialsUrl({ AWS_CONTAINER_CREDENTIALS_FULL_URI: 'http://169.254.170.23/v1/credentials' })).toBe('http://169.254.170.23/v1/credentials');
        expect(containerCredentialsUrl({ AWS_CONTAINER_CREDENTIALS_FULL_URI: 'http://127.0.0.1:9911/creds' })).toBe('http://127.0.0.1:9911/creds');
        expect(() => containerCredentialsUrl({ AWS_CONTAINER_CREDENTIALS_FULL_URI: 'http://evil.test/creds' })).toThrow('AWS_CONTAINER_CREDENTIALS_FULL_URI');
    });

    it('is undefined outside a container with a role', () => {
        expect(containerCredentialsUrl({})).toBeUndefined();
    });
});

describe('containerCredentials', () => {
    const make = (fetchFn: jest.Mock, env: Record<string, string> = { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '/v2/credentials/abc' }) =>
        containerCredentials(env, { fetch: fetchFn, now: () => NOW, schedule: jest.fn() });

    it('reads the role credentials once ready, the secret and token never shown', async () => {
        const c = make(jest.fn().mockResolvedValue(answer()));
        await c.ready();
        expect(c.accessKeyId).toBe('ASIAROLE');
        expect(c.secretAccessKey).toBe(SECRET);
        expect(c.sessionToken).toBe(TOKEN);
        for (const shown of [JSON.stringify(c), JSON.stringify({ ...c }), inspect(c, { depth: 5 })]) {
            expect(shown).not.toContain(SECRET);
            expect(shown).not.toContain(TOKEN);
        }
    });

    it('sends the authorization token of a full URI', async () => {
        const fetchFn = jest.fn().mockResolvedValue(answer());
        await make(fetchFn, { AWS_CONTAINER_CREDENTIALS_FULL_URI: 'http://169.254.170.23/v1/credentials', AWS_CONTAINER_AUTHORIZATION_TOKEN: 'auth-value' }).ready();
        expect(fetchFn.mock.calls[0][1].headers).toEqual({ Authorization: 'auth-value' });
    });

    it('refuses to sign before the first read', () => {
        const c = make(jest.fn().mockReturnValue(new Promise(() => undefined)));
        void c.ready();
        expect(() => c.secretAccessKey).toThrow('not loaded');
        expect(c.accessKeyId).toBe('');
    });

    it('a failed first read fails ready', async () => {
        await expect(make(jest.fn().mockResolvedValue(new Response('no', { status: 500 }))).ready()).rejects.toThrow('container credentials');
    });

    it('refreshes 15 minutes before they expire, and keeps the old ones when a refresh fails', async () => {
        const schedule = jest.fn();
        const fetchFn = jest.fn().mockResolvedValueOnce(answer()).mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce(answer({ AccessKeyId: 'ASIANEXT' }));
        const c = containerCredentials({ AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '/v2/credentials/abc' }, { fetch: fetchFn, now: () => NOW, schedule });
        await c.ready();
        expect(schedule).toHaveBeenLastCalledWith(expect.any(Function), 6 * 3600_000 - 15 * 60_000);
        await schedule.mock.calls.at(-1)[0]();
        expect(c.accessKeyId).toBe('ASIAROLE');
        expect(schedule).toHaveBeenLastCalledWith(expect.any(Function), 30_000);
        await schedule.mock.calls.at(-1)[0]();
        expect(c.accessKeyId).toBe('ASIANEXT');
    });
});

describe('instanceRoleCredentials (EC2, IMDSv2)', () => {
    const IMDS = 'http://169.254.169.254';
    const imds = (role: Response = answer({ Code: 'Success' })) =>
        jest.fn(async (url: string, init: { method?: string }) => {
            if (url === `${IMDS}/latest/api/token`) return init.method === 'PUT' ? new Response('imds-session', { status: 200 }) : new Response('', { status: 405 });
            if (url === `${IMDS}/latest/meta-data/iam/security-credentials/`) return new Response('dev-evidence-role\n', { status: 200 });
            if (url === `${IMDS}/latest/meta-data/iam/security-credentials/dev-evidence-role`) return role;
            return new Response('', { status: 404 });
        });

    it('reads the role with an IMDSv2 session token, never an unsigned v1 call', async () => {
        const fetchFn = imds();
        const c = instanceRoleCredentials({ fetch: fetchFn, now: () => NOW, schedule: jest.fn() });
        await c.ready();
        expect(c.accessKeyId).toBe('ASIAROLE');
        expect(c.secretAccessKey).toBe(SECRET);
        expect(c.sessionToken).toBe(TOKEN);
        const [tokenUrl, tokenInit] = fetchFn.mock.calls[0];
        expect(tokenUrl).toBe(`${IMDS}/latest/api/token`);
        expect(tokenInit.method).toBe('PUT');
        expect(tokenInit.headers['X-aws-ec2-metadata-token-ttl-seconds']).toBeDefined();
        for (const [, init] of fetchFn.mock.calls.slice(1)) expect(init.headers['X-aws-ec2-metadata-token']).toBe('imds-session');
        for (const shown of [JSON.stringify(c), inspect(c, { depth: 5 })]) expect(shown).not.toContain(SECRET);
    });

    it('an instance with no role fails ready', async () => {
        const fetchFn = jest.fn(async (url: string) => (url.endsWith('/api/token') ? new Response('t', { status: 200 }) : new Response('', { status: 404 })));
        await expect(instanceRoleCredentials({ fetch: fetchFn, now: () => NOW, schedule: jest.fn() }).ready()).rejects.toThrow('instance role');
    });

    it('a role answer that is not Success fails ready', async () => {
        await expect(instanceRoleCredentials({ fetch: imds(answer({ Code: 'AssumeRoleUnauthorizedAccess' })), now: () => NOW, schedule: jest.fn() }).ready()).rejects.toThrow('instance role');
    });

    it('refreshes 15 minutes before they expire', async () => {
        const schedule = jest.fn();
        await instanceRoleCredentials({ fetch: imds(), now: () => NOW, schedule }).ready();
        expect(schedule).toHaveBeenLastCalledWith(expect.any(Function), 6 * 3600_000 - 15 * 60_000);
    });
});
