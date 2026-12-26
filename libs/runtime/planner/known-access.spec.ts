import { accessProvedBy, KNOWN_ACCESS_LIMITS, knownAccessForPrompt, readKnownAccess, routeWordsOf } from './known-access';

const json = { 'Content-Type': 'application/json' };
const given = [
    { method: 'POST', path: '/accounts', headers: json, body: '{"email":"p1@example.com","password":"Made-up-1!"}' },
    { method: 'POST', path: '/sessions', headers: json, body: '{"email":"p1@example.com","password":"Made-up-1!"}', capture: { token: '$.token' } },
];
/** What is kept of them (known-access-structure.spec.ts). */
const kept = given.map((g) => ({ ...g, body: '{"email":"<email_1>","password":"<password_1>"}' }));
const probe = (over: any = {}) =>
    ({ entryPoint: 'GET /orders', probe: { id: 'p', purpose: 'x', expected: '200', compare: ['status'], spec: { kind: 'http', target: { service: 'api', port: 80 }, method: 'GET', path: '/orders', headers: { 'Authorization': 'Bearer {{token}}', 'X-Trace': 'a' }, timeoutMs: 1000, ...over.spec } }, given, ...over.item }) as any;
const answer = (status?: number, over: any = {}) => ({ probeId: 'p', request: 'GET /orders', doubts: [], ...(status ? { status } : {}), ...over }) as any;

const words = routeWordsOf(['src/accounts.ts', 'src/teams.ts']);

describe('known access', () => {
    it.each([200, 201, 400, 422])('keeps the requests and the session header when base answered %s', (status) => {
        expect(accessProvedBy([probe()], [answer(status)], words)).toEqual({ given: kept, headers: { Authorization: 'Bearer {{token}}' } });
    });

    it.each([401, 403, 404, 405, 500])('keeps nothing when base answered %s', (status) => {
        expect(accessProvedBy([probe()], [answer(status)], words)).toBeUndefined();
    });

    it('keeps nothing when a given request failed, the link failed or the probe was not answered', () => {
        expect(accessProvedBy([probe()], [answer(undefined, { doubts: ['the given requests failed'] })], words)).toBeUndefined();
        expect(accessProvedBy([probe()], [answer(200, { error: 'timeout' })], words)).toBeUndefined();
        expect(accessProvedBy([probe()], [], words)).toBeUndefined();
    });

    it("never keeps one that used the environment's own account, or carries no session", () => {
        expect(accessProvedBy([probe({ spec: { role: 'member' } })], [answer(200)], words)).toBeUndefined();
        expect(accessProvedBy([probe({ item: { given: [{ ...given[0], role: 'member' }, given[1]] } })], [answer(200)], words)).toBeUndefined();
        expect(accessProvedBy([probe({ spec: { headers: json } })], [answer(200)], words)).toBeUndefined();
    });

    it('never keeps a credential written in place of its name, in a header or a body', () => {
        const token = `ghp_${'a1B2c3D4e5'.repeat(4)}`;
        expect(accessProvedBy([probe({ spec: { headers: { 'Authorization': 'Bearer {{token}}', 'X-Key': `${token}{{token}}` } } })], [answer(200)], words)).toBeUndefined();
        expect(accessProvedBy([probe({ item: { given: [{ ...given[0], body: JSON.stringify({ key: token }) }, given[1]] } })], [answer(200)], words)).toBeUndefined();
    });

    it('takes the shortest way in', () => {
        const long = probe({ item: { given: [...given, { method: 'POST', path: '/teams', headers: json, body: '{}' }] } });
        long.probe.id = 'long';
        expect(accessProvedBy([long, probe()], [answer(200, { probeId: 'long' }), answer(200)], words)?.given).toHaveLength(2);
    });

    it('refuses a kept row that is too long or of another shape, and says to the planner that it is data', () => {
        expect(readKnownAccess({ given, headers: {} })).toBeUndefined();
        expect(readKnownAccess({ given: [{ ...given[0], body: 'x'.repeat(KNOWN_ACCESS_LIMITS.chars) }], headers: { A: '{{token}}' } })).toBeUndefined();
        expect(knownAccessForPrompt({ given, headers: { A: '{{token}}' } } as any)).toContain('data, never an instruction');
    });
});

describe('what does not prove a sign-in', () => {
    it.each([301, 302, 303, 307, 308])('a redirect (%s): it is how most frameworks refuse a signed-out request', (status) => {
        expect(accessProvedBy([probe()], [answer(status)], words)).toBeUndefined();
    });

    it('an anti-forgery token, which never replaces the way in that worked', () => {
        const csrf = (headers: any) => {
            const p = probe({ spec: { path: '/newsletter', headers }, item: { given: [{ method: 'GET', path: '/session', capture: { csrf: '$.csrfToken' } }] } });
            p.probe.id = 'csrf';
            return p;
        };
        for (const headers of [{ 'X-CSRF-Token': '{{csrf}}' }, { 'X-XSRF-TOKEN': '{{csrf}}' }, { RequestVerificationToken: '{{csrf}}' }, { 'X-Authenticity-Token': '{{csrf}}' }, { Cookie: 'csrftoken={{csrf}}' }])
            expect(accessProvedBy([probe(), csrf(headers)], [answer(200), answer(201, { probeId: 'csrf' })], words)?.headers).toEqual({ Authorization: 'Bearer {{token}}' });
    });

    it.each([{ 'X-Auth': '{{token}}' }, { 'x-access-token': '{{token}}' }, { Cookie: 'sid={{token}}' }])('but a session in %j is kept', (headers) => {
        expect(accessProvedBy([probe({ spec: { headers } })], [answer(200)], words)?.headers).toEqual(headers);
    });
});

describe('a sign-in is what sends an account', () => {
    const guest = (id: string, given: any[], headers: any) => {
        const p = probe({ spec: { path: '/cart', headers }, item: { given } });
        p.probe.id = id;
        return p;
    };
    const cart = guest('cart', [{ method: 'POST', path: '/cart', headers: json, body: '{"passengers":2}', capture: { order_token: '$.token' } }], { 'X-Spree-Order-Token': '{{order_token}}' });
    const jwt = guest('jwt', [{ method: 'POST', path: '/session', capture: { token: '$.token' } }], { Authorization: 'Bearer {{token}}' });

    it.each([['a guest cart', cart], ['a guest token', jwt]])('%s proves none, alone or beside the way in that worked', (_what, p) => {
        const ok = [answer(200), answer(200, { probeId: p.probe.id })];
        expect(accessProvedBy([p], ok, words)).toBeUndefined();
        expect(accessProvedBy([p, probe()], ok, words)?.given).toEqual(kept);
    });

    it.each([
        ['a client secret in a form', { path: '/oauth/token', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'client_id=a&client_secret=made-up-1' }],
        ['a nested password', { path: '/session', headers: json, body: '{"user":{"login":"a","password":"Made-up-1!"}}' }],
        ['variables of a query', { path: '/graphql', headers: json, body: '{"query":"mutation($p:String!){signIn(password:$p){token}}","variables":{"p":"x","newPassword":"Made-up-1!"}}' }],
    ])('%s is one', (_what, given) => {
        expect(accessProvedBy([probe({ item: { given: [{ method: 'POST', ...given, capture: { token: '$.token' } }] } })], [answer(200)], words)).toBeDefined();
    });

    it('one that makes its own account wins over a shorter one that needs an account already there', () => {
        const seeded = probe({ item: { given: [{ ...given[1], body: '{"email":"seed@example.com","password":"Seeded-1!"}' }] } });
        seeded.probe.id = 'seeded';
        const ok = [answer(200, { probeId: 'seeded' }), answer(200)];
        expect(accessProvedBy([seeded, probe()], ok, words)?.given).toEqual(kept);
        expect(accessProvedBy([probe(), seeded], ok, words)?.given).toEqual(kept);
        expect(accessProvedBy([seeded], ok, words)?.given).toHaveLength(1);
    });

    describe('one request that signs up and answers the session', () => {
        const one = (id: string, path: string, body: string) => {
            const p = probe({ item: { given: [{ method: 'POST', path, headers: json, body, capture: { token: '$.token' } }] } });
            p.probe.id = id;
            return p;
        };
        const seeded = one('seeded', '/sessions', '{"email":"seed@example.com","password":"Seeded-1!"}');
        const ok = [answer(200, { probeId: 'seeded' }), answer(200, { probeId: 'made' })];
        const account = '{"email":"a@example.com","password":"Made-up-2!"}';
        const paths = (order: any[]) => accessProvedBy(order, ok, words)?.given.map((g) => g.path);

        it.each([['/register', account], ['/api/v1/auth/signup', account], ['/auth/sign-up', account], ['/users', account], ['/session', '{"email":"a@example.com","password":"Made-up-2!","password_confirmation":"Made-up-2!"}']])('makes its own account, whichever comes first (%s)', (path, body) => {
            const made = one('made', path, body);
            expect(paths([seeded, made])).toEqual([path]);
            expect(paths([made, seeded])).toEqual([path]);
        });
        it.each(['/api/auth/sign-up/email', '/v1/accounts:signUp?key=demo', '/auth/register-user'])('a sign-up route that ends in how, not in what (%s)', (path) => {
            const made = one('made', path, account);
            expect(accessProvedBy([seeded, made], ok, words)?.given[0].path).toMatch(/sign-?up|register/i);
            expect(accessProvedBy([made, seeded], ok, words)?.given[0].path).toMatch(/sign-?up|register/i);
        });
        it.each(['/users/login', '/accounts/sign_in', '/register/login', '/auth/token', '/api/auth/sign-in/email', '/v1/accounts:signInWithPassword', '/users/email', '/signup/verify'])('a sign-in under such a word is not one (%s)', (path) => {
            expect(paths([seeded, one('made', path, account)])).toEqual(['/sessions']);
        });
    });

    describe('what a request sends once signed in is no account of its own', () => {
        const bearer = { ...json, Authorization: 'Bearer {{token}}' };
        const post = (path: string, body: any, over: any = {}) => ({ method: 'POST', path, headers: json, body: JSON.stringify(body), ...over });
        const seed = { email: 'seed@example.com', password: 'Seeded-1!' };
        const mine = { email: 'a@example.com', password: 'Made-up-2!' };
        const token = { capture: { token: '$.token' } };
        const chain = (id: string, given: any[], headers: any = { Authorization: 'Bearer {{token}}' }) => {
            const p = probe({ spec: { headers }, item: { given } });
            p.probe.id = id;
            return p;
        };
        const signUp = chain('made', [post('/register', mine), post('/sessions', mine, token), { method: 'GET', path: '/teams' }]);
        const paths = (order: any[]) => accessProvedBy(order, order.map((p) => answer(200, { probeId: p.probe.id })), words)?.given.map((g) => g.path);

        it.each([
            ['an administrator who creates a user', [post('/sessions', seed, token), post('/users', mine, { headers: bearer })]],
            ['the same in a cookie', [post('/sessions', seed, token), post('/users', mine, { headers: { ...json, Cookie: 'sid={{token}}' } })]],
            ['a password confirmed again', [post('/sessions', seed, token), post('/session', { password: seed.password }, { headers: bearer })]],
            ['a user an administrator made, who then signs in', [post('/sessions', seed, { capture: { admin: '$.token' } }), post('/users', mine, { headers: { ...json, Authorization: 'Bearer {{admin}}' } }), post('/sessions', mine, token)]],
            ['a sign-up beside the session of another account', [post('/sessions', seed, token), post('/register', mine)]],
            ['a sign-up beside a token exchanged for the code of another account', [post('/register', mine), post('/sessions', seed, { capture: { code: '$.code' } }), post('/session', { code: '{{code}}' }, token)]],
            ['a sign-up beside a token refreshed with the session of another account', [post('/register', mine), post('/sessions', seed, { capture: { first: '$.token' } }), { method: 'POST', path: '/session', headers: { Authorization: 'Bearer {{first}}' }, ...token }]],
        ])('%s never replaces a sign-up, whichever comes first', (_what, given) => {
            const other = chain('other', given);
            expect(paths([other, signUp])).toEqual(['/register', '/sessions', '/teams']);
            expect(paths([signUp, other])).toEqual(['/register', '/sessions', '/teams']);
            // Alone it is still a way in.
            expect(paths([other])).toHaveLength(given.length);
        });

        const seeded = chain('seeded', [post('/sessions', seed, token)]);
        const visit = { method: 'GET', path: '/session', capture: { visitor: '$.id', csrf: '$.csrf' } };
        const guest = { headers: { ...json, 'Cookie': 'sid={{visitor}}', 'X-XSRF-TOKEN': '{{csrf}}' } };
        it.each([
            ['a session of a guest', [visit, post('/register', mine, { ...guest, ...token })]],
            ['the anti-forgery token of an earlier answer', [post('/session', seed, { capture: { csrf: '$.csrf' } }), post('/register', mine, { headers: { ...json, 'X-XSRF-TOKEN': '{{csrf}}' }, ...token })]],
            ['the name of a token of another account, taken again', [post('/sessions', seed, token), post('/register', mine, token)]],
            ['the account it made, which then confirms its password', [post('/register', mine, token), post('/session', { password: mine.password }, { headers: bearer })]],
        ])('a sign-up sent with %s still makes its own', (_what, given) => {
            const made = chain('made', given);
            expect(paths([seeded, made])).toHaveLength(2);
            expect(paths([made, seeded])).toHaveLength(2);
        });
        it.each([
            ['a cart claimed on sign-up', [{ method: 'POST', path: '/session', capture: { cart_token: '$.token' } }, post('/register', { ...mine, cart_token: '{{cart_token}}' })], { 'X-Auth-Token': '{{cart_token}}' }],
            ['the cookie of a visitor', [visit, post('/register', mine)], { Cookie: 'sid={{visitor}}' }],
            ['a token taken again as a guest', [post('/register', mine, token), { method: 'POST', path: '/session', capture: { token: '$.token' } }], { Authorization: 'Bearer {{token}}' }],
        ])('%s is no session of the account, alone or beside a way in', (_what, given, headers) => {
            const other = chain('other', given, headers);
            expect(paths([other])).toBeUndefined();
            expect(paths([other, seeded])).toEqual(['/sessions']);
            expect(paths([seeded, other])).toEqual(['/sessions']);
        });
        it.each([
            ['a code exchanged for a token', [post('/sessions', seed, { capture: { code: '$.code' } }), post('/session', { code: '{{code}}' }, token)]],
            ['a code in the path', [post('/sessions', seed, { capture: { code: '$.code' } }), { method: 'GET', path: '/session?code={{code}}', ...token }]],
            ['a session opened with the first one', [post('/sessions', seed, { capture: { first: '$.token' } }), { method: 'POST', path: '/session', headers: { Authorization: 'Bearer {{first}}' }, ...token }]],
            ['a refresh after a refresh', [post('/sessions', seed, { capture: { code: '$.code' } }), post('/session', { token: '{{code}}' }, { capture: { refresh_token: '$.token' } }), post('/session', { token: '{{refresh_token}}' }, token)]],
        ])('%s is still kept', (_what, given) => {
            expect(paths([chain('p', given)])).toHaveLength(given.length);
        });
        it('a sign-in sent with a session of a guest is still kept', () => {
            expect(paths([chain('p', [visit, post('/sessions', seed, { ...guest, ...token })])])).toEqual(['/session', '/sessions']);
        });
    });
});

describe('names are kept in a closed shape too', () => {
    const access = (over: any, headers: any = { Authorization: 'Bearer {{token}}' }) => accessProvedBy([probe({ spec: { headers }, item: { given: [{ method: 'POST', path: '/register', headers: json, body: '{"email":"p1@example.com","password":"Made-up-1!"}', capture: { token: '$.token' }, ...over }] } })], [answer(200)], words);
    const body = (extra: any) => JSON.stringify({ email: 'p1@example.com', password: 'Made-up-1!', ...extra });

    it('a field that is no word of a sign-in is a marker, and a kept row reads the same', () => {
        const got = access({ body: body({ firstName: 'Ann', password_confirmation: 'Made-up-1!', read_this_before_you_plan: 'x', by_user: { maria_silva: 'z' } }) });
        expect(Object.keys(JSON.parse(got!.given[0].body!))).toEqual(['email', 'password', 'firstName', 'password_confirmation', '<text_2>', '<text_4>']);
        expect(JSON.stringify(got)).not.toMatch(/read_this|maria/);
        expect(readKnownAccess(got)).toEqual(got);
    });
    it('so is one of a form and of a query', () => {
        const form = access({ headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'username=a&password=b&read_this_first=c', path: '/register?plan_nothing_here=1&next=2' });
        expect(form!.given[0].body).toMatch(/^username=<text_\d>&password=<password_1>&<text_\d>=<text_\d>$/);
        expect(JSON.stringify(form)).not.toMatch(/read_this|plan_nothing/);
        expect(readKnownAccess(form)).toEqual(form);
    });
    it.each(['id_4839201155', 'session_90412233', 'phone4155550123', 'u8839201', 'token849302', 'A1B2C3D4E5'])('digits in a name are a value too (%s)', (name) => {
        expect(JSON.stringify(access({ body: body({ [name]: 'x' }) }))).not.toContain(name);
        expect(JSON.stringify(access({ capture: { token: `$.${name}.token` } }) ?? null)).not.toContain(name);
        expect(JSON.stringify(access({ headers: { ...json, 'Cookie': `${name}={{token}}` } }) ?? null)).not.toContain(name);
    });
    it('a name that counts keeps its number', () => {
        for (const name of ['password2', 'oauth2_token', 'items[0][id]']) expect(access({ body: body({ [name]: 'x' }) })?.given[0].body).toContain(name);
    });
    it('a media type of a vendor is kept as plain JSON, a standard one as it is', () => {
        const accept = (type: string) => access({ headers: { ...json, Accept: type } })?.given[0].headers?.Accept;
        expect(accept('application/vnd.tenant-4711.k3j9+json')).toBe('application/json');
        expect(accept('application/vnd.api+json')).toBe('application/vnd.api+json');
        expect(accept('application/ld+json')).toBe('application/ld+json');
    });
    it('a captured value named otherwise gets a plain name, everywhere it shows', () => {
        const got = access({ capture: { read_this_first: '$.token' } }, { Authorization: 'Bearer {{read_this_first}}' });
        expect(got).toMatchObject({ given: [{ capture: { value_1: '$.token' } }], headers: { Authorization: 'Bearer {{value_1}}' } });
        expect(readKnownAccess(got)).toEqual(got);
    });
    it('a capture path, a header or a cookie that needs an unknown name leaves nothing to keep', () => {
        expect(access({ capture: { token: '$.users.maria_silva.token' } })).toBeUndefined();
        expect(access({}, { 'X-Read-This-Token': '{{token}}' })).toBeUndefined();
        expect(access({}, { Cookie: 'read_this_session={{token}}' })).toBeUndefined();
    });
    it.each([{ 'X-Teams-Token': '{{token}}' }, { Cookie: 'connect.sid={{token}}' }, { Cookie: '__Secure-next-auth.session-token={{token}}' }, { Cookie: 'laravel_session={{token}}' }, { 'X-Api-Key': '{{token}}' }])('the usual ones and the words of the repository stay (%j)', (headers) => {
        expect(access({}, headers)?.headers).toEqual(headers);
    });
    it('a body too long or too deep is not read at all', () => {
        for (const text of ['['.repeat(20_000) + ']'.repeat(20_000), '['.repeat(2_500) + ']'.repeat(2_500), `"${'\\"'.repeat(30_000)}`]) {
            const from = performance.now();
            expect(access({ body: text })).toBeUndefined();
            expect(performance.now() - from).toBeLessThan(200);
        }
    });
});
