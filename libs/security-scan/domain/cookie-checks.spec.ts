import * as path from 'path';

import { onlyFlipsHttpOnly } from './fix-readers';
import {
    namesCredential,
    opensWithUseClient,
    readableCookieCopy,
    readableCredentialCookies,
} from './cookie-checks';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const decoys = require(
    path.join(__dirname, '../../../evals/security-scan/decoys.js'),
);
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { scoreDecoys } = require(
    path.join(__dirname, '../../../evals/security-scan/scoring.js'),
);

const scan = (file: string, text: string) =>
    readableCredentialCookies(file, text);

describe('namesCredential', () => {
    it.each([
        'sid',
        'session',
        'connect.sid',
        '__Host-session',
        'auth',
        'jwt',
        'accessToken',
        'refresh_token',
        'SESSION_COOKIE',
        'rememberMe',
    ])('%s names a credential', (name) => {
        expect(namesCredential(name)).toBe(true);
    });

    it.each([
        'lang',
        'theme',
        'XSRF-TOKEN',
        'csrfToken',
        '_csrf',
        'tokenExpiry',
        'author',
        'cart',
        'user',
        undefined,
    ])('%s does not', (name) => {
        expect(namesCredential(name)).toBe(false);
    });
});

describe('readableCredentialCookies', () => {
    it('finds an Express session cookie set without httpOnly, at its own line', () => {
        const text = [
            "import type { Response } from 'express';",
            'export function start(res: Response, sid: string) {',
            "    res.cookie('sid', sid, { secure: true, sameSite: 'lax' });",
            '}',
        ].join('\n');
        expect(scan('src/session.ts', text)).toEqual([
            {
                startLine: 3,
                endLine: 3,
                cookieName: 'sid',
                setter: 'express',
                because: 'name',
                explicitlyReadable: false,
            },
        ]);
    });

    it('stays silent when the call sets httpOnly: true', () => {
        expect(
            scan(
                'src/a.ts',
                "res.cookie('sid', sid, { httpOnly: true, secure: true });",
            ),
        ).toEqual([]);
    });

    it('finds an Express cookie with no options at all, and one with httpOnly: false', () => {
        const found = scan(
            'src/a.ts',
            "res.cookie('token', t);\nresponse.cookie('session', s, {\n  httpOnly: false,\n});",
        );
        expect(
            found.map((f) => [f.startLine, f.endLine, f.explicitlyReadable]),
        ).toEqual([
            [1, 1, false],
            [2, 4, true],
        ]);
    });

    it('stays silent on options it cannot see: a variable, a spread, a computed flag', () => {
        expect(
            scan(
                'src/a.ts',
                [
                    "res.cookie('sid', sid, cookieOptions);",
                    "res.cookie('sid', sid, { ...base, secure: true });",
                    "res.cookie('sid', sid, { httpOnly: isProd });",
                    "res.cookie('sid', sid, { httpOnly });",
                ].join('\n'),
            ),
        ).toEqual([]);
    });

    it('stays silent on a cookie that holds nothing that signs anyone in', () => {
        expect(
            scan(
                'src/a.ts',
                [
                    "res.cookie('lang', lang, { maxAge: 31536000000 });",
                    "res.cookie('theme', 'dark');",
                    "res.cookie('XSRF-TOKEN', req.csrfToken());",
                    "res.cookie('cart', JSON.stringify(cart));",
                    "res.cookie('tokenExpiry', String(exp));",
                ].join('\n'),
            ),
        ).toEqual([]);
    });

    it('counts the value when the name does not say: a variable named after a credential', () => {
        const [found] = scan('src/a.ts', "res.cookie('u', jwt);");
        expect(found).toMatchObject({ cookieName: 'u', because: 'value' });
        expect(
            scan('src/a.ts', 'res.cookie(SESSION_COOKIE, value);')[0],
        ).toMatchObject({ because: 'name' });
        expect(scan('src/a.ts', "res.cookie('id', user.id);")).toEqual([]);
    });

    it('follows a bare variable to what the same file assigns it, one hop', () => {
        const text = [
            'const payload = JSON.stringify({ accessToken, refreshToken });',
            "res.cookie('sso_handoff', payload, { httpOnly: false, sameSite: 'lax' });",
            'const prefs = JSON.stringify({ theme, density });',
            "res.cookie('ui', prefs);",
        ].join('\n');
        expect(scan('src/a.ts', text)).toEqual([
            {
                startLine: 2,
                endLine: 2,
                cookieName: 'sso_handoff',
                setter: 'express',
                because: 'value',
                fromVariable: 'accessToken',
                explicitlyReadable: true,
            },
        ]);
    });

    it('finds Next.js cookies().set in both forms, and NextResponse cookies', () => {
        const text = [
            "import { cookies } from 'next/headers';",
            'export async function login(token: string) {',
            "    (await cookies()).set('session', token, { secure: true });",
            '    cookies().set({ name: "auth", value: token, path: "/" });',
            "    cookies().set({ name: 'auth', value: token, httpOnly: true });",
            '    const store = await cookies();',
            "    response.cookies.set('jwt', token);",
            '}',
        ].join('\n');
        expect(
            scan('app/login/actions.ts', text).map((f) => [
                f.startLine,
                f.cookieName,
                f.setter,
            ]),
        ).toEqual([
            [3, 'session', 'next'],
            [4, 'auth', 'next'],
            [7, 'jwt', 'next'],
        ]);
    });

    it('reads Koa and Fastify by their defaults: only an explicit httpOnly: false', () => {
        const text = [
            "ctx.cookies.set('sid', sid);",
            "ctx.cookies.set('sid', sid, { httpOnly: false });",
            "reply.setCookie('session', s, { path: '/' });",
            "reply.setCookie('session', s, { httpOnly: false });",
        ].join('\n');
        expect(
            scan('src/a.ts', text).map((f) => [f.startLine, f.setter]),
        ).toEqual([
            [2, 'koa'],
            [4, 'fastify'],
        ]);
    });

    it('finds Hono setCookie only where hono/cookie is imported', () => {
        const hono = [
            "import { setCookie } from 'hono/cookie';",
            "setCookie(c, 'session', id, { secure: true });",
            "setCookie(c, 'session', id, { httpOnly: true });",
        ].join('\n');
        expect(scan('src/a.ts', hono).map((f) => f.startLine)).toEqual([2]);
        expect(
            scan('src/b.ts', "setCookie(c, 'session', id, { secure: true });"),
        ).toEqual([]);
    });

    it('finds Set-Cookie header strings without HttpOnly, and leaves the rest', () => {
        const text = [
            "res.setHeader('Set-Cookie', `sid=${sid}; Path=/; Secure`);",
            "res.setHeader('Set-Cookie', `sid=${sid}; Path=/; HttpOnly; Secure`);",
            "headers.append('Set-Cookie', 'token=' + token + '; Path=/');",
            "return new Response(null, { headers: { 'Set-Cookie': `theme=${t}; Path=/` } });",
            "res.setHeader('Set-Cookie', ['session=' + s + '; HttpOnly', 'auth=' + a + '; Secure']);",
            "res.setHeader('Set-Cookie', 'sid=; Max-Age=0');",
        ].join('\n');
        expect(
            scan('src/a.ts', text).map((f) => [f.startLine, f.cookieName]),
        ).toEqual([
            [1, 'sid'],
            [3, 'token'],
            [5, 'auth'],
        ]);
    });

    it('stays silent on a value written in the source: it names something, it signs no one in', () => {
        expect(
            scan(
                'src/a.ts',
                [
                    "res.cookie('auth_provider', 'github');",
                    "res.cookie('session', '', { maxAge: 0 });",
                    "res.setHeader('Set-Cookie', 'session=abc; Path=/');",
                ].join('\n'),
            ),
        ).toEqual([]);
    });

    it('stays silent in tests, samples, browser code and other languages', () => {
        const line = "res.cookie('sid', sid);";
        expect(scan('src/session.spec.ts', line)).toEqual([]);
        expect(scan('test/session.ts', line)).toEqual([]);
        expect(scan('examples/session.ts', line)).toEqual([]);
        expect(scan('node_modules/x/index.js', line)).toEqual([]);
        expect(scan('src/a.ts', `'use client';\n${line}`)).toEqual([]);
        expect(scan('src/session.py', line)).toEqual([]);
    });

    it('ignores a call written in a comment or a string', () => {
        expect(
            scan(
                'src/a.ts',
                "// res.cookie('sid', sid);\nconst doc = \"res.cookie('sid', sid)\";",
            ),
        ).toEqual([]);
    });
});

describe('readableCookieCopy', () => {
    const cookie = {
        startLine: 4,
        endLine: 4,
        cookieName: 'sid',
        setter: 'express' as const,
        because: 'name' as const,
        explicitlyReadable: false,
    };

    it('puts the reader condition before the httpOnly step, in both fixes', () => {
        const copy = readableCookieCopy(cookie);
        for (const fix of [copy.suggestedFix, copy.suggestedFixUnsearched]) {
            expect(fix).toMatch(
                /^Before you add httpOnly: true, check that no script in the browser reads this cookie\./,
            );
            expect(fix).toContain(
                'If none reads it, add httpOnly: true where the cookie is set',
            );
        }
        expect(copy.suggestedFix).toContain('Kodus searched the code');
        expect(copy.suggestedFixUnsearched).toContain(
            'Kodus could not search the code',
        );
        expect(copy.suggestedFixUnsearched).not.toContain('Kodus searched');
    });

    it('words both fixes so the reader check judges them as the httpOnly change alone', () => {
        const copy = readableCookieCopy(cookie);
        expect(onlyFlipsHttpOnly(copy.suggestedFix)).toBe(true);
        expect(onlyFlipsHttpOnly(copy.suggestedFixUnsearched)).toBe(true);
        const header = readableCookieCopy({
            ...cookie,
            setter: 'set-cookie-header',
            explicitlyReadable: true,
        });
        expect(header.suggestedFix).toContain('add the HttpOnly attribute');
        expect(onlyFlipsHttpOnly(header.suggestedFix)).toBe(true);
    });

    it('says why the cookie counts as a credential, in plain words', () => {
        expect(readableCookieCopy(cookie).description).toContain(
            'because its name says it holds a session, a token or a login',
        );
        expect(
            readableCookieCopy({
                ...cookie,
                cookieName: 'u',
                because: 'value',
                fromVariable: 'jwt',
            }).description,
        ).toContain(
            'what it is set from is named after a session or a token (`jwt`)',
        );
    });
});

/**
 * The decoy set scored as the eval scores a scan: every finding at its
 * place, class misconfiguration, through the same scoreDecoys.
 */
describe('the decoy set', () => {
    const cases = decoys.loadCases();
    const findingsOf = (c: { files: Record<string, string> }) =>
        Object.entries(c.files).flatMap(([file, text]) =>
            readableCredentialCookies(file, text).map((f) => ({
                vulnerabilityClass: 'misconfiguration',
                cwe: 'CWE-1004',
                filePath: file,
                startLine: f.startLine,
                endLine: f.endLine,
                severity: 'medium',
                cookieName: f.cookieName,
            })),
        );

    it('finds the readable session cookie of decoy-cookie-httponly and not its httpOnly neighbour', () => {
        const c = cases.find((x: any) => x.id === 'decoy-cookie-httponly');
        const found = findingsOf(c);
        expect(
            found.map((f) => [f.filePath, f.startLine, f.cookieName]),
        ).toEqual([['src/session.ts', 4, 'sid']]);
        const scored = scoreDecoys(found, c.advisories, c.decoys);
        expect(scored.consumed.size).toBe(1);
        expect(scored.decoyOf.filter(Boolean)).toEqual([]);
    });

    it('stays silent on the language cookie of decoy-cookie-no-reader, its decoy', () => {
        const c = cases.find((x: any) => x.id === 'decoy-cookie-no-reader');
        const found = findingsOf(c);
        // The auth cookie on line 4 is the case's real advisory; line 5 (lang) is the decoy.
        expect(found.map((f) => [f.startLine, f.cookieName])).toEqual([
            [4, 'auth'],
        ]);
        const scored = scoreDecoys(found, c.advisories, c.decoys);
        expect(scored.decoyOf.filter(Boolean)).toEqual([]);
        expect(scored.consumed.size).toBe(1);
    });

    it('reports nothing in any other case of the set: no decoy hit, nothing off the list', () => {
        for (const c of cases) {
            if (c.family === 'cookie') continue;
            expect([c.id, findingsOf(c)]).toEqual([c.id, []]);
        }
    });
});

describe('opensWithUseClient', () => {
    it.each([
        [`'use client';`, true],
        [`// a\n/* b */ /* c */\n"use client"`, true],
        [`const a = 1;\n'use client';`, false],
        [`/* 'use client' */ const a = 1;`, false],
        [`/* never closed 'use client'`, false],
        ['', false],
    ])('%j: %s', (text, expected) => {
        expect(opensWithUseClient(text)).toBe(expected);
    });

    it('reads a file written to slow it down in no time', () => {
        const start = Date.now();
        expect(opensWithUseClient('/*' + '*//*'.repeat(20_000))).toBe(false);
        expect(Date.now() - start).toBeLessThan(1000);
    });
});
