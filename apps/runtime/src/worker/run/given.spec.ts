import type { Given } from '@libs/runtime/contracts/probe-given';
import type { Probe } from '@libs/runtime/probe';

import { playGiven } from './given';

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
/** A signed session token as an app issues it: three base64url parts, longer than an id. */
const TOKEN = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: 'u1', email: 'probe@example.com', role: 'owner', status: 'active', organizationId: 'o'.repeat(36), teamId: 't'.repeat(36), iat: 1, exp: 2, iss: 'app', aud: 'web' })}.${'s'.repeat(43)}`;

const JSON_BODY = { 'Content-Type': 'application/json' };
const ACCOUNT = '{"email":"probe@example.com","password":"Example-Passw0rd"}';
const GIVEN: Given = [
    { method: 'POST', path: '/auth/sign-up', headers: JSON_BODY, body: ACCOUNT },
    { method: 'POST', path: '/auth/login', headers: JSON_BODY, body: ACCOUNT, capture: { token: '$.data.accessToken' } },
];
const PROBE: Probe = {
    id: 'settings',
    spec: { kind: 'http', target: { service: 'api', port: 3000 }, method: 'GET', path: '/settings', headers: { Authorization: 'Bearer {{token}}' }, timeoutMs: 10_000 },
    origin: 'agent',
    purpose: 'the settings of a new account',
    expected: '200',
    compare: ['status', 'json'],
};

describe('playGiven: a probe that makes its own account', () => {
    const play = (loginStatus = 200) => {
        const sent: Probe[] = [];
        const env = {
            probe: async (_claim: string, p: Probe, stepId: string) => {
                sent.push(p);
                const login = p.spec.kind === 'http' && p.spec.path === '/auth/login';
                return { stepId, transport: 'ok', imageId: 'img', http: login ? { status: loginStatus, body: JSON.stringify({ data: { accessToken: TOKEN } }) } : { status: 201, body: '{}' } };
            },
        } as never;
        return { sent, played: playGiven({ env, claimId: 'base', probe: PROBE, given: GIVEN, stepIdOf: (i, t) => `g${i}${t}`, sleep: async () => undefined }) };
    };

    it('signs up, signs in and sends the token whole in the header of the probe', async () => {
        expect(TOKEN.length).toBeGreaterThan(256);
        const { sent, played } = play();
        expect(await played).toMatchObject({ probe: { spec: { headers: { Authorization: `Bearer ${TOKEN}` } } } });
        expect(sent.map((p) => p.spec.kind === 'http' && p.spec.path)).toEqual(['/auth/sign-up', '/auth/login']);
    });

    it('hands over the writes the observer logged, never a read', async () => {
        const env = {
            probe: async (_claim: string, p: Probe, stepId: string) => {
                const spec = p.spec as { method: string; path: string };
                return { stepId, transport: 'ok', imageId: 'img', http: { status: 200, body: '{}' }, requests: [{ method: spec.method, route: spec.path, status: 200 }] };
            },
        } as never;
        const given: Given = [{ method: 'GET', path: '/token' }, { method: 'POST', path: '/reconcile' }];
        const probe = { ...PROBE, spec: { ...PROBE.spec, headers: {} } } as Probe;
        expect(await playGiven({ env, claimId: 'base', probe, given, stepIdOf: (i, t) => `g${i}${t}`, sleep: async () => undefined })).toMatchObject({ writes: [{ method: 'POST', route: '/reconcile' }] });
    });

    it('says which step stopped when the sign-in refuses the new account', async () => {
        expect(await play(401).played).toMatchObject({ failure: 'given request 2 (POST /auth/login) answered 401' });
    });
});

describe('playGiven: a token the machine masks and keeps (probe.run hold)', () => {
    /** The machine as it is: the answer comes back masked; one that keeps values says which. */
    const play = (keeps: boolean, given: Given = GIVEN) => {
        const sent: Array<{ probe: Probe; hold?: unknown }> = [];
        const env = {
            probe: async (_claim: string, p: Probe, stepId: string, _evidence: unknown, hold?: { capture?: { name: string }[] }) => {
                sent.push({ probe: p, hold });
                const login = p.spec.kind === 'http' && p.spec.path === '/auth/login';
                const body = login ? JSON.stringify({ data: { accessToken: '[redacted:jwt]', userId: 7 } }) : '{}';
                return { stepId, transport: 'ok', imageId: 'img', http: { status: login ? 200 : 201, body }, ...(keeps && login && hold?.capture ? { held: ['token'] } : {}) };
            },
        } as never;
        return { sent, played: playGiven({ env, claimId: 'base', probe: PROBE, given, stepIdOf: (i, t) => `g${i}${t}`, sleep: async () => undefined }) };
    };

    it('leaves {{token}} in the probe and names the step that holds it', async () => {
        const { sent, played } = play(true);
        const out = await played;
        expect(out).toEqual({ probe: PROBE, hold: { fill: [{ name: 'token', from: 'g10' }] } });
        expect(sent[1].hold).toEqual({ capture: [{ name: 'token', path: [{ key: 'data' }, { key: 'accessToken' }] }] });
    });

    it('fills a later given request from the machine and an id from the answer', async () => {
        const given: Given = [
            GIVEN[0],
            { ...GIVEN[1], capture: { token: '$.data.accessToken', user: '$.data.userId' } },
            { method: 'POST', path: '/users/{{user}}/teams', headers: { ...JSON_BODY, Authorization: 'Bearer {{token}}' }, body: '{}' },
        ];
        const { sent, played } = play(true, given);
        expect(await played).toMatchObject({ hold: { fill: [{ name: 'token', from: 'g10' }] } });
        expect(sent[2]).toMatchObject({ probe: { spec: { path: '/users/7/teams', headers: { Authorization: 'Bearer {{token}}' } } }, hold: { fill: [{ name: 'token', from: 'g10' }] } });
    });

    it('never sends the marker as a token when the machine cannot keep it', async () => {
        const { sent, played } = play(false);
        const out = (await played) as { failure: string };
        expect(out).toMatchObject({ failure: expect.stringContaining('answered 200 with token masked'), notKept: true });
        // Why it was not kept is not known here.
        expect(out.failure).not.toContain('8 characters');
        expect(sent).toHaveLength(2);
    });
});
