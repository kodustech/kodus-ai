import { accessProvedBy, knownAccessForPrompt, readKnownAccess } from './known-access';

// What is kept of a sign-in is its structure: enough for the next planner to write it again, and no text of the plan.

const json = { 'Content-Type': 'application/json' };
const NOTE = 'Lorem ipsum: dolor sit amet, consectetur.';
const signUp = { method: 'POST', path: '/accounts', headers: json, body: JSON.stringify({ user: { email: 'p1@example.com', password: 'Made-up-1!', nickname: NOTE }, age: 34, terms: true, ref: null }) };
const signIn = { method: 'POST', path: '/sessions', headers: json, body: '{"email":"p1@example.com","password":"Made-up-1!"}', capture: { token: '$.data.token' } };
const headers = { Authorization: 'Bearer {{token}}' };
const read = (given: unknown[], h: unknown = headers) => readKnownAccess({ given, headers: h });

describe('the structure kept of a sign-in', () => {
    it('keeps paths, keys, captures and slots, and says which values are the same', () => {
        const access = accessProvedBy(
            [{ entryPoint: 'GET /me', given: [signUp, signIn], probe: { id: 'p', spec: { kind: 'http', method: 'GET', path: '/me', target: { service: 'api', port: 80 }, headers, timeoutMs: 1 } } }] as never,
            [{ probeId: 'p', request: 'GET /me', status: 200, doubts: [] }] as never,
        );
        expect(access).toEqual({
            given: [
                { method: 'POST', path: '/accounts', headers: json, body: '{"user":{"email":"<email_1>","password":"<password_1>","nickname":"<text_1>"},"age":"<number_1>","terms":true,"ref":null}' },
                { method: 'POST', path: '/sessions', headers: json, body: '{"email":"<email_1>","password":"<password_1>"}', capture: { token: '$.data.token' } },
            ],
            headers,
        });
        // Read again, and again: the same.
        expect(readKnownAccess(JSON.parse(JSON.stringify(access)))).toEqual(access);
    });

    it('reads a row that holds values as its structure', () => {
        const prompt = knownAccessForPrompt(read([signUp, signIn])!);
        for (const text of [NOTE, 'Made-up-1!', 'p1@example.com', '34']) expect(prompt).not.toContain(text);
        expect(prompt).toContain('stands for a value that was not kept');
    });

    it('keeps a slot in a body, in quotes or not, and marks the text around it', () => {
        const made = { method: 'POST', path: '/teams/{{team}}/members', headers: { ...json, ...headers }, body: '{"team_id":{{team}},"token":"{{token}}","name":"team {{team}} of mine"}' };
        const access = read([{ ...signIn, capture: { token: '$.token', team: '$.items[0].id' } }, made]);
        expect(access!.given[1]).toEqual({ ...made, body: '{"team_id":{{team}},"token":"{{token}}","name":"<text_1>{{team}}<text_2>"}' });
        expect(readKnownAccess(access)).toEqual(access);
    });

    it('keeps the fields of a form, and nothing of a body it cannot read', () => {
        const form = { ...signIn, headers: { 'Content-Type': 'application/x-www-form-urlencoded; note=anything' }, body: 'user%5Bemail%5D=p1%40example.com&password=Made-up-1!&csrf={{csrf}}' };
        const first = { method: 'GET', path: '/csrf?next=somewhere', capture: { csrf: '$.csrf' } };
        const access = read([first, form]);
        expect(access!.given).toEqual([
            { ...first, path: '/csrf?next=<text_1>' },
            { ...form, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'user[email]=<email_1>&password=<password_1>&csrf={{csrf}}' },
        ]);
        expect(readKnownAccess(access)).toEqual(access);
        expect(read([{ ...signIn, body: NOTE }])!.given[0].body).toBe('<text_1>');
    });

    it('keeps the content headers and the ones that carry a slot, without the text beside it', () => {
        const access = read([signIn, { method: 'POST', path: '/teams', headers: { ...json, 'Accept': 'application/json, */*', 'X-Api-Key': 'opaque-value-0001', 'Cookie': 'theme=opaque-value-0001; sid={{token}}', 'X-Session': 'opaque-value-0001 {{token}}' }, body: '{}' }], { ...headers, 'X-Fixed': NOTE });
        expect(access!.given[1].headers).toEqual({ ...json, 'Accept': 'application/json', 'Cookie': 'sid={{token}}', 'X-Session': '<text_1>{{token}}' });
        expect(access!.headers).toEqual(headers);
    });

    it('marks an opaque segment of a path', () => {
        expect(read([{ ...signIn, path: '/invites/a1b2c3d4e5f6a7b8c9/accept' }])!.given[0].path).toBe('/invites/<text_1>/accept');
    });

    it('marks a value of the account wherever a path carries it, by its shape or because a body sends it as one', () => {
        const access = read([
            { method: 'GET', path: '/users/p1@example.com/exists' },
            { ...signIn, path: '/login/shortpw/text', body: '{"email":"p1@example.com","password":"shortpw","kind":"text"}' },
        ]);
        expect(access!.given.map((g) => g.path)).toEqual(['/users/<email_1>/exists', '/login/<password_1>/text']);
        expect(access!.given[1].body).toBe('{"email":"<email_1>","password":"<password_1>","kind":"<text_1>"}');
        expect(readKnownAccess(access)).toEqual(access);
    });

    it.each<[string, unknown[], unknown?]>([
        ['prose in a path', [{ ...signIn, path: `/accounts/${NOTE.replaceAll(' ', '%20')}` }]],
        ['a long path', [{ ...signIn, path: `/${'accounts/'.repeat(40)}` }]],
        ['prose in a query key', [{ ...signIn, path: `/accounts?${NOTE}=1` }]],
        ['prose in a body key', [{ ...signIn, body: JSON.stringify({ [NOTE]: 'x' }) }]],
        ['a long body key', [{ ...signIn, body: JSON.stringify({ ['a'.repeat(100)]: 'x' }) }]],
        ['a body of many fields', [{ ...signIn, body: JSON.stringify(Array.from({ length: 500 }, () => 1)) }]],
        ['a deep body', [{ ...signIn, body: '['.repeat(50) + ']'.repeat(50) }]],
        ['a long capture path', [{ ...signIn, capture: { token: `$.${'a'.repeat(100)}` } }]],
        ['a capture that is no path', [{ ...signIn, capture: { token: NOTE } }]],
        ['a long header name', [signIn], { [`X-${'a'.repeat(80)}`]: '{{token}}' }],
        ['a slot no request captures', [signIn], { Authorization: 'Bearer {{other}}' }],
        ['a slot used before its capture', [{ ...signUp, headers: { ...json, ...headers } }, signIn]],
        ['an account of the environment', [{ ...signIn, role: 'member' }]],
        ['no header with a slot', [signIn], { 'X-Fixed': 'a' }],
    ])('keeps nothing with %s', (_what, given, h = headers) => {
        expect(read(given, h)).toBeUndefined();
    });
});
