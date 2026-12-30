import { SAMPLE_PATH } from './dev-place';
import { isSkippedPath } from './surface/collect-surface';

/**
 * A cookie that holds a sign-in credential, set where page scripts can read
 * it: no `httpOnly: true` where the code sets it. A code fact, read from one
 * file with no model call. It speaks only when the code shows that the cookie
 * carries a credential (its name, or the variable it is set from, says
 * session, token, auth...) and shows how it is set: options passed as a
 * variable, a spread or a computed flag are not seen, and stay silent.
 */
export type CookieSetter =
    'express' | 'next' | 'hono' | 'koa' | 'fastify' | 'set-cookie-header';

export interface ReadableCredentialCookie {
    /** 1-based lines of the call that sets the cookie. */
    startLine: number;
    endLine: number;
    /** The cookie's name when the code spells it; unset when it is a variable. */
    cookieName?: string;
    setter: CookieSetter;
    /** What shows the cookie carries a credential. */
    because: 'name' | 'value';
    /** The variable the cookie is set from, when that is what shows it. */
    fromVariable?: string;
    /** The code sets httpOnly: false (or, for a header, no HttpOnly). */
    explicitlyReadable: boolean;
}

/** Words of a cookie name or a variable that mean a sign-in credential. */
const CREDENTIAL_WORD =
    /^(?:sessions?|sess|sessid|sessionid|sid|jsessionid|phpsessid|tokens?|auth|authn|authorization|authtoken|jwt|jwts|bearer|refresh|refreshtoken|access|accesstoken|idtoken|apikey|credentials?|remember|rememberme)$/;

/** A word that makes the name about something else than the credential. */
const NOT_CREDENTIAL_WORD =
    /^(?:csrf|xsrf|expires?|expiry|expiration|exp|ttl|type|kind|present|exists|hint|redirect|return|returnto|state|nonce|consent|theme|lang|locale|count)$/;

/** Words of a name: split on punctuation and camelCase, lower case. */
export function nameWords(name: string): string[] {
    return name
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .split(/[^A-Za-z0-9]+/)
        .map((w) => w.toLowerCase())
        .filter(Boolean);
}

/**
 * Whether a cookie name or a variable names a sign-in credential. A CSRF
 * cookie is never one: the double-submit pattern needs page scripts to read
 * it.
 */
export function namesCredential(name: string | undefined): boolean {
    if (!name) return false;
    if (/csrf|xsrf/i.test(name)) return false;
    const words = nameWords(name);
    if (words.some((w) => NOT_CREDENTIAL_WORD.test(w))) return false;
    return words.some((w) => CREDENTIAL_WORD.test(w));
}

const SOURCE_FILE = /\.(?:[cm]?[jt]sx?)$/i;

/**
 * Whether a file opens with the "use client" directive, after any comments.
 * Read step by step: one pattern over repeated comments can take forever on
 * a file written to make it.
 */
export function opensWithUseClient(text: string): boolean {
    let i = 0;
    for (;;) {
        while (i < text.length && /\s/.test(text[i])) i++;
        const comment = text.startsWith('//', i)
            ? '\n'
            : text.startsWith('/*', i)
              ? '*/'
              : undefined;
        if (!comment) return /^['"]use client['"]/.test(text.slice(i, i + 12));
        const end = text.indexOf(comment, i + 2);
        if (end < 0) return false;
        i = end + comment.length;
    }
}

/** Skips a string, template literal or comment starting at `i`; -1 when none starts there. */
function skipNonCode(text: string, i: number): number {
    const ch = text[i];
    if (ch === '/' && text[i + 1] === '/') {
        const nl = text.indexOf('\n', i);
        return nl === -1 ? text.length : nl;
    }
    if (ch === '/' && text[i + 1] === '*') {
        const end = text.indexOf('*/', i + 2);
        return end === -1 ? text.length : end + 2;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
        let j = i + 1;
        let depth = 0;
        while (j < text.length) {
            const c = text[j];
            if (c === '\\') {
                j += 2;
                continue;
            }
            if (ch === '`' && c === '$' && text[j + 1] === '{') {
                depth++;
                j += 2;
                continue;
            }
            if (ch === '`' && depth > 0 && c === '}') {
                depth--;
                j++;
                continue;
            }
            if (depth === 0 && c === ch) return j + 1;
            if (ch !== '`' && c === '\n') return j;
            j++;
        }
        return text.length;
    }
    return -1;
}

/**
 * The top-level arguments of the call whose `(` is at `open`, and where the
 * call ends. Undefined when it does not close within a bounded stretch.
 */
function callArgs(
    text: string,
    open: number,
): { args: string[]; end: number } | undefined {
    const args: string[] = [];
    let depth = 0;
    let from = open + 1;
    const limit = Math.min(text.length, open + 4000);
    for (let i = open; i < limit; i++) {
        const skipped = skipNonCode(text, i);
        if (skipped !== -1) {
            i = skipped - 1;
            continue;
        }
        const c = text[i];
        if ('([{'.includes(c)) depth++;
        else if (')]}'.includes(c)) {
            depth--;
            if (depth === 0) {
                const last = text.slice(from, i).trim();
                if (last) args.push(last);
                return { args, end: i };
            }
        } else if (c === ',' && depth === 1) {
            args.push(text.slice(from, i).trim());
            from = i + 1;
        }
    }
    return undefined;
}

/** The text of a plain string literal, or undefined. */
function literalOf(arg: string | undefined): string | undefined {
    const m = /^(['"`])([^'"`$\\\n]*)\1$/.exec((arg ?? '').trim());
    return m ? m[2] : undefined;
}

/** The identifiers an expression ends on, outermost last: `tokens.access` -> access. */
function valueNames(arg: string | undefined): string[] {
    const expr = (arg ?? '').trim();
    if (!expr || literalOf(expr) !== undefined) return [];
    if (/^(?:\d|true\b|false\b|null\b|undefined\b)/.test(expr)) return [];
    return (expr.match(/[A-Za-z_$][\w$]*/g) ?? []).filter(
        (w) =>
            !/^(?:await|new|String|JSON|stringify|encodeURIComponent|toString|this)$/.test(
                w,
            ),
    );
}

/**
 * The credential-named identifier what a cookie is set from shows: in the
 * expression itself, or, for a bare variable, in what the same file assigns
 * to it (`const payload = JSON.stringify({ accessToken })`). One hop only.
 */
function credentialFrom(
    arg: string | undefined,
    text: string,
): string | undefined {
    const direct = valueNames(arg).find(namesCredential);
    if (direct) return direct;
    const id = /^[A-Za-z_$][\w$]*$/.exec((arg ?? '').trim())?.[0];
    if (!id) return undefined;
    const init = new RegExp(
        `\\b(?:const|let|var)\\s+${id.replace(/[\\$]/g, '\\$&')}\\s*(?::[^=]+)?=\\s*([^;\\n]+)`,
    ).exec(text)?.[1];
    return valueNames(init).find(namesCredential);
}

type HttpOnly = 'true' | 'false' | 'missing' | 'unknown';

/** What an options argument says about httpOnly. */
function httpOnlyOf(options: string | undefined): HttpOnly {
    if (options === undefined || options === '') return 'missing';
    const o = options.trim();
    if (/\bhttpOnly\s*:\s*false\b/.test(o)) return 'false';
    if (!o.startsWith('{')) return 'unknown';
    if (/\bhttpOnly\s*:\s*true\b/.test(o)) return 'true';
    // A computed flag, a shorthand or a spread: set somewhere Kodus does not read.
    if (/\bhttpOnly\b|\.\.\./.test(o)) return 'unknown';
    return 'missing';
}

/** Setters whose default leaves the cookie readable by page scripts. */
const READABLE_BY_DEFAULT: Record<CookieSetter, boolean> = {
    'express': true,
    'next': true,
    'hono': true,
    // Koa's cookies default to httpOnly; @fastify/cookie can set it for
    // every call where the plugin is registered, which may be another file.
    'koa': false,
    'fastify': false,
    'set-cookie-header': true,
};

/** Where the strings, template literals and comments of a file are. */
function nonCodeRanges(text: string): [number, number][] {
    const out: [number, number][] = [];
    for (let i = 0; i < text.length; i++) {
        const end = skipNonCode(text, i);
        if (end === -1) continue;
        out.push([i, end]);
        i = end - 1;
    }
    return out;
}

/** Inside a string or a comment: written about, not run. */
const insideNonCode = (ranges: [number, number][], index: number) =>
    ranges.some(([from, to]) => from < index && index < to);

const lineAt = (text: string, index: number) =>
    text.slice(0, index).split('\n').length;

interface Call {
    setter: CookieSetter;
    /** Index of the call's `(`. */
    open: number;
    start: number;
    /** Positional: [name, value, options]; object form: one object. */
    shape: 'positional' | 'hono' | 'object-or-positional';
}

function callsOf(text: string): Call[] {
    const calls: Call[] = [];
    const nextFile = /from\s+['"]next\/(?:headers|server)['"]/.test(text);
    const honoFile = /from\s+['"]hono\/cookie['"]/.test(text);
    const add = (
        re: RegExp,
        setter:
            CookieSetter | ((m: RegExpExecArray) => CookieSetter | undefined),
        shape: Call['shape'],
    ) => {
        let m: RegExpExecArray | null;
        while ((m = re.exec(text))) {
            const s = typeof setter === 'function' ? setter(m) : setter;
            if (!s) continue;
            calls.push({
                setter: s,
                open: m.index + m[0].length - 1,
                start: m.index,
                shape,
            });
        }
    };
    // Express: res.cookie(name, value, options), on any response object.
    add(
        /\b[\w$]*(?:res|Res|response|Response|resp)\s*\.\s*cookie\s*\(/g,
        'express',
        'positional',
    );
    // Next.js: cookies().set(...), (await cookies()).set(...), a cookie
    // store from next/headers, and a NextResponse's cookies.set(...).
    add(
        /\bcookies\s*\(\s*\)\s*\)?\s*\.\s*set\s*\(/g,
        'next',
        'object-or-positional',
    );
    add(
        /\b([\w$]+)\s*\.\s*cookies\s*\.\s*set\s*\(/g,
        (m) =>
            /^(?:ctx|context|koaCtx)$/.test(m[1])
                ? 'koa'
                : nextFile
                  ? 'next'
                  : undefined,
        'object-or-positional',
    );
    if (nextFile) {
        add(
            /\b(?:cookieStore|cookieJar|jar)\s*\.\s*set\s*\(/g,
            'next',
            'object-or-positional',
        );
    }
    // Hono: setCookie(c, name, value, options).
    if (honoFile) add(/\bsetCookie\s*\(/g, 'hono', 'hono');
    // Fastify: reply.setCookie(name, value, options).
    add(/\.\s*setCookie\s*\(/g, 'fastify', 'positional');
    return calls.sort((a, b) => a.start - b.start);
}

/** One `name=value; attrs` cookie string of a Set-Cookie header, as its literal pieces. */
interface HeaderCookie {
    name: string;
    valueExpr?: string;
    attrs: string;
    start: number;
    end: number;
}

/**
 * The cookies a Set-Cookie header sets in the statement after `at`: each
 * string or template literal that begins with `name=` starts one, and the
 * literals after it (concatenated attributes) belong to it.
 */
function headerCookies(text: string, at: number): HeaderCookie[] {
    const out: HeaderCookie[] = [];
    const stop = (() => {
        // The statement: to the first `;` or blank line outside literals, bounded.
        const limit = Math.min(text.length, at + 1500);
        let depth = 0;
        for (let i = at; i < limit; i++) {
            const skipped = skipNonCode(text, i);
            if (skipped !== -1) {
                i = skipped - 1;
                continue;
            }
            const c = text[i];
            if ('([{'.includes(c)) depth++;
            else if (')]}'.includes(c)) {
                depth--;
                if (depth < 0) return i;
            } else if (c === ';' && depth <= 0) return i;
        }
        return limit;
    })();
    let current: HeaderCookie | undefined;
    for (let i = at; i < stop; i++) {
        const end = skipNonCode(text, i);
        if (end === -1 || text[i] === '/') {
            if (end !== -1) i = end - 1;
            continue;
        }
        const body = text.slice(i + 1, end - 1);
        const named = /^\s*([A-Za-z0-9_.!#$%&'*+^|~-]+)=/.exec(body);
        if (named && !/^set-cookie$/i.test(named[1])) {
            if (current) out.push(current);
            const rest = body.slice(named[0].length);
            const interp = /^\$\{([^}]*)\}/.exec(rest);
            // `'sid=' + token + '; Path=/'`: the value follows the literal.
            const after = /^\s*\+\s*([^+;'"`]+)/.exec(text.slice(end));
            current = {
                name: named[1],
                valueExpr: interp
                    ? interp[1]
                    : rest
                      ? undefined
                      : after?.[1]?.trim(),
                attrs: rest,
                start: i,
                end,
            };
        } else if (current) {
            current.attrs += body;
            current.end = end;
        }
        i = end - 1;
    }
    if (current) out.push(current);
    return out;
}

/**
 * Every place in one JavaScript or TypeScript file that sets a cookie the
 * code shows to hold a sign-in credential, without httpOnly. Empty for tests,
 * samples, generated or vendored files and browser code ('use client').
 */
export function readableCredentialCookies(
    path: string,
    text: string,
): ReadableCredentialCookie[] {
    if (
        !SOURCE_FILE.test(path) ||
        isSkippedPath(path) ||
        SAMPLE_PATH.test(path)
    )
        return [];
    if (opensWithUseClient(text)) return [];
    const out: ReadableCredentialCookie[] = [];
    const quoted = nonCodeRanges(text);

    for (const call of callsOf(text)) {
        if (insideNonCode(quoted, call.start)) continue;
        const parsed = callArgs(text, call.open);
        if (!parsed) continue;
        let { args } = parsed;
        if (call.shape === 'hono') args = args.slice(1);
        let nameArg: string | undefined;
        let valueArg: string | undefined;
        let options: string | undefined;
        if (
            call.shape !== 'hono' &&
            args.length === 1 &&
            args[0].startsWith('{')
        ) {
            // Object form: cookies().set({ name, value, httpOnly, ... }).
            const obj = args[0];
            nameArg = /\bname\s*:\s*([^,}\n]+)/.exec(obj)?.[1];
            valueArg = /\bvalue\s*:\s*([^,}\n]+)/.exec(obj)?.[1];
            options = obj;
        } else {
            [nameArg, valueArg, options] = args;
        }
        if (nameArg === undefined || valueArg === undefined) continue;
        // A value written in the source is no one's credential: a cookie
        // that holds 'github' or '' says which, or clears it.
        if (literalOf(valueArg) !== undefined) continue;
        const flag = httpOnlyOf(options);
        if (flag === 'true' || flag === 'unknown') continue;
        if (flag === 'missing' && !READABLE_BY_DEFAULT[call.setter]) continue;
        const cookieName = literalOf(nameArg);
        if (cookieName !== undefined && /csrf|xsrf/i.test(cookieName)) continue;
        // A name the code keeps in a constant counts by the constant's name:
        // res.cookie(SESSION_COOKIE, ...).
        const byName = namesCredential(
            cookieName ?? /^[A-Za-z_$][\w$.]*$/.exec(nameArg.trim())?.[0],
        );
        const fromVariable =
            !byName &&
            (cookieName === undefined || !nonCredentialName(cookieName))
                ? credentialFrom(valueArg, text)
                : undefined;
        if (!byName && !fromVariable) continue;
        out.push({
            startLine: lineAt(text, call.start),
            endLine: lineAt(text, parsed.end),
            ...(cookieName !== undefined ? { cookieName } : {}),
            setter: call.setter,
            because: byName ? 'name' : 'value',
            ...(fromVariable ? { fromVariable } : {}),
            explicitlyReadable: flag === 'false',
        });
    }

    const header = /(['"`])set-cookie\1\s*[,:]/gi;
    let m: RegExpExecArray | null;
    while ((m = header.exec(text))) {
        if (insideNonCode(quoted, m.index)) continue;
        for (const c of headerCookies(text, m.index + m[0].length)) {
            if (/\bhttponly\b/i.test(c.attrs)) continue;
            // A value written in the literal is no one's credential, and an
            // empty one clears the cookie.
            if (!c.valueExpr) continue;
            if (/csrf|xsrf/i.test(c.name)) continue;
            const byName = namesCredential(c.name);
            const fromVariable =
                !byName && !nonCredentialName(c.name)
                    ? credentialFrom(c.valueExpr, text)
                    : undefined;
            if (!byName && !fromVariable) continue;
            out.push({
                startLine: lineAt(text, c.start),
                endLine: lineAt(text, c.end),
                cookieName: c.name,
                setter: 'set-cookie-header',
                because: byName ? 'name' : 'value',
                ...(fromVariable ? { fromVariable } : {}),
                explicitlyReadable: true,
            });
        }
    }
    return out.sort((a, b) => a.startLine - b.startLine);
}

/** A name that says what else the cookie is: its value does not make it a credential. */
function nonCredentialName(name: string): boolean {
    return nameWords(name).some((w) => NOT_CREDENTIAL_WORD.test(w));
}

/** The weakness: a sensitive cookie without the HttpOnly flag. */
export const READABLE_COOKIE_CWE = 'CWE-1004';

const shown = (s: string) => s.replace(/[^\w.$-]/g, '').slice(0, 64);

/**
 * The finding's words, plain for a reader who is not a security expert. The
 * fix is a condition first: a browser script that reads the cookie stops
 * working once it is httpOnly, and the reader check that runs on the finding
 * lists the readers Kodus found by the cookie's name. Kept to the httpOnly
 * change alone, so that check judges it.
 */
export function readableCookieCopy(c: ReadableCredentialCookie): {
    title: string;
    description: string;
    /** When the reader check searched the code for the cookie's name. */
    suggestedFix: string;
    /** When it could not: nothing to search by, or the search failed. */
    suggestedFixUnsearched: string;
} {
    const name = c.cookieName ? shown(c.cookieName) : undefined;
    const which = name ? `the cookie "${name}"` : 'a cookie';
    const header = c.setter === 'set-cookie-header';
    const how = header
        ? 'in a Set-Cookie header with no HttpOnly attribute'
        : c.explicitlyReadable
          ? 'with httpOnly: false'
          : 'and leaves out httpOnly: true';
    const why =
        c.because === 'name'
            ? 'its name says it holds a session, a token or a login'
            : `what it is set from is named after a session or a token (\`${shown(c.fromVariable ?? '')}\`)`;
    const flag = header ? 'the HttpOnly attribute' : 'httpOnly: true';
    return {
        title: name
            ? `Cookie "${name}" carries a credential that page scripts can read`
            : 'A cookie that carries a credential can be read by page scripts',
        description: [
            `This code sets ${which} ${how}.`,
            `Kodus treats it as a credential because ${why}.`,
            'A cookie like this can be read by any script running on the page, so one cross-site scripting bug anywhere on the site would let an attacker copy it and act as the logged-in user.',
        ].join(' '),
        suggestedFix: fixText(
            flag,
            'Kodus searched the code for the name of this cookie and lists the readers it found with this issue.',
        ),
        suggestedFixUnsearched: fixText(
            flag,
            'Kodus could not search the code for readers of this cookie here, so look for browser code that reads it through document.cookie or a cookie library.',
        ),
    };
}

/** The fix, condition first: the httpOnly step holds only when no page script reads the cookie. */
const fixText = (flag: string, readers: string) =>
    [
        `Before you add ${flag}, check that no script in the browser reads this cookie.`,
        readers,
        `If none reads it, add ${flag} where the cookie is set, so page scripts can no longer read it.`,
        `If a browser script does read it, change that script to ask the server for what it needs first, then add ${flag}.`,
    ].join(' ');
