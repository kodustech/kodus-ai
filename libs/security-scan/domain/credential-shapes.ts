/**
 * Credentials by their published shapes: one list for every place the scan
 * looks for them (the pattern scan that guides the auditors, agent files,
 * the repository sweep). A name like "token" is not enough: only a value
 * that looks issued counts. Each source is valid in JavaScript and in
 * ripgrep, and none is told what the value was: the value is the secret.
 */
/** A database URL with a password, in every shape the scan reads. */
const DATABASE_URL =
    /\b(postgres(ql)?|mysql|mongodb(\+srv)?|redis|rediss|amqps?):[/][/][^\s:@'"/]{1,64}:[^\s:@'"/$<{]{6,128}@(\[[0-9a-fA-F:]{2,39}\]|[^\s:@'"/?#\[]{1,253})/;

export const CREDENTIAL_SHAPES: ReadonlyArray<readonly [string, RegExp]> = [
    ['AWS access key', /\b(AKIA|ASIA)[0-9A-Z]{16}\b/],
    ['GitHub token', /\b(gh[pousr]_[A-Za-z0-9]{36,}|github_pat_\w{60,})\b/],
    ['GitLab token', /\bglpat-[\w-]{20,}\b/],
    ['Slack token', /\bxox[abposr]-[\w-]{10,}\b/],
    ['Anthropic key', /\bsk-ant-[\w-]{20,}\b/],
    ['OpenAI key', /\bsk-(proj-)?[A-Za-z0-9]{32,}\b/],
    ['Google API key', /\bAIza[\w-]{35}\b/],
    ['Stripe live key', /\b[rs]k_live_[0-9a-zA-Z]{24,}\b/],
    ['npm token', /\bnpm_[A-Za-z0-9]{36}\b/],
    ['SendGrid key', /\bSG\.[\w-]{22}\.[\w-]{43}\b/],
    ['Google service account key', /"private_key_id"\s*:\s*"[a-f0-9]{40}"/],
    ['Azure storage key', /AccountKey=[A-Za-z0-9+/]{80,}={0,2}/],
    ['database URL with a password', DATABASE_URL],
    // The header and the rest of its line: a header followed by "..." or a
    // name is documentation, not a key. See privateKeyBody.
    [
        'private key',
        /-----BEGIN [A-Z ]*PRIVATE KEY-----[ \t\\n"']*[^\n]{0,120}/,
    ],
];

/** For the pattern scan: every shape in one ripgrep alternation. */
export const KNOWN_KEY_FORMAT = CREDENTIAL_SHAPES.map(
    ([, re]) => re.source,
).join('|');

/**
 * Documentation placeholders (AKIAIOSFODNN7EXAMPLE, ghp_xxxx…, a password
 * of "password") are not credentials.
 */
export function isPlaceholder(value: string): boolean {
    // A database URL: "...", a <name> or the word "password" read as a
    // placeholder only in the password. The same text in the host or the
    // path (`db.prod.internal...`) is prose around a real URL.
    const pw = URL_PASSWORD.exec(value)?.[1];
    if (pw !== undefined) {
        // The placeholder words are read in the password alone: a host or a
        // path that says "example" or "fake" belongs to a real URL. The colon
        // and @ keep the whole-URL forms (`:password@`, `:secret@`) in play.
        return (
            WHOLE_PLACEHOLDER.test(`:${pw}@`) ||
            PASSWORD_PLACEHOLDER.test(pw) ||
            // A masked password: [REDACTED], [password]…
            /[\[\]]/.test(pw)
        );
    }
    return (
        WHOLE_PLACEHOLDER.test(value) ||
        PASSWORD_PLACEHOLDER.test(value) ||
        // A masked password: [REDACTED], [password]…
        /^[a-z][a-z0-9+.-]*:\/\/[^\s:@/]*:[^\s@]*[\[\]]/i.test(value)
    );
}

/** The password of a URL with credentials: the text between the colon and the last @. */
const URL_PASSWORD = /^[a-z][a-z0-9+.-]*:\/\/[^\s:@/]*:([^\s@]*)@/i;
/** Placeholder text that is one anywhere in a matched value. */
const WHOLE_PLACEHOLDER =
    /EXAMPLE|x{4}|(.)\1{7,}|dummy|fake|changeme|placeholder|your[_-]|:password@|:pass(word)?123@|:secret@|redacted|\*{3,}|[$%]\{|\{\{/i;
/** Placeholder text that only counts in the value that would be the secret. */
const PASSWORD_PLACEHOLDER = /\.{3}|\u2026|<[^<>]*>|\bpassw?o?r?d\b/i;

const PRIVATE_KEY_HEADER = /^-----BEGIN [A-Z ]*PRIVATE KEY-----/;

/**
 * What follows a private key header on its line: a key body (`body`), nothing
 * (`empty`: the body is on the next line) or something else such as "..." or
 * a name (`none`: documentation, not a key). The text is read here and never
 * kept.
 */
export function privateKeyBody(match: string): 'body' | 'empty' | 'none' {
    // Quotes, whitespace and the joins of a string literal split over lines
    // (`"-----BEGIN ...-----\\n" +`) or a shell redirect (`> key.pem`) end the
    // line with the header: the body is on the next one.
    const tail = match
        .replace(PRIVATE_KEY_HEADER, '')
        .replace(/^(\\n|["'\s+,;)\\])+/, '');
    if (!tail || /^>>?\s*\S+$/.test(tail)) return 'empty';
    return /^[A-Za-z0-9+/=]{24}/.test(tail) ? 'body' : 'none';
}

/**
 * A database URL that only opens a database on the same machine: a
 * developer's local password, not reported as a leak. It is still masked
 * wherever text is shown: the same password is often used elsewhere.
 */
const LOCAL_HOST =
    /:[/][/][^\s]*@(localhost|127(\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|host\.docker\.internal)(?![\w.-])/i;

const notReported = (value: string) =>
    PRIVATE_KEY_HEADER.test(value)
        ? privateKeyBody(value) === 'none'
        : isPlaceholder(value) || LOCAL_HOST.test(value);

/** Masking keeps a local URL masked: only a placeholder or a non-key is left. */
const notMasked = (value: string) =>
    PRIVATE_KEY_HEADER.test(value)
        ? privateKeyBody(value) === 'none'
        : isPlaceholder(value);

/** The kind of a matched value, or nothing when it is a placeholder. */
export function credentialKind(value: string): string | undefined {
    if (notReported(value)) return undefined;
    return CREDENTIAL_SHAPES.find(([, re]) => re.test(value))?.[0];
}

/** The first credential in a text and its line, by kind, never its value. */
export function firstCredential(
    body: string,
): { kind: string; line: number } | undefined {
    for (const [kind, re] of CREDENTIAL_SHAPES) {
        const match = new RegExp(re.source, 'g');
        let m: RegExpExecArray | null;
        while ((m = match.exec(body)))
            if (!notReported(m[0]))
                return {
                    kind,
                    line: body.slice(0, m.index).split('\n').length,
                };
    }
    return undefined;
}

/** What may sit between the lines of a key quoted in code: breaks, quotes, joins. */
const KEY_LINE_JOIN = /(?:\\[nrt]|[\s"'`,;()\\]|\+(?=\s))*/y;
/** What an encrypted key opens with, before its first line. */
const KEY_ENCRYPTION =
    /(?:(?:\\[nrt]|[\s"'`+])*(?:Proc-Type|DEK-Info): [A-Za-z0-9,-]+)+/y;
const KEY_LINE = /[A-Za-z0-9+/=]{24,}/y;
/** The longest private key looked for, in characters. */
const MAX_KEY_BLOCK = 20_000;

/**
 * Private keys whole, not their first line: through the end marker, or, in a
 * text cut before it, through the last line of key.
 */
function maskKeyBlocks(text: string): string {
    const header = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----/g;
    let out = '';
    let from = 0;
    let m: RegExpExecArray | null;
    while ((m = header.exec(text))) {
        const start = header.lastIndex;
        const block = text.slice(start, start + MAX_KEY_BLOCK);
        const close = /-----(BEGIN|END) [A-Z ]{0,40}PRIVATE KEY-----/.exec(
            block,
        );
        let end = start;
        if (
            close?.[1] === 'END' &&
            /[A-Za-z0-9+/=]{24}/.test(block.slice(0, close.index))
        )
            end = start + close.index + close[0].length;
        else {
            KEY_ENCRYPTION.lastIndex = start;
            let at = KEY_ENCRYPTION.exec(text)
                ? KEY_ENCRYPTION.lastIndex
                : start;
            for (;;) {
                KEY_LINE_JOIN.lastIndex = at;
                KEY_LINE_JOIN.exec(text);
                KEY_LINE.lastIndex = KEY_LINE_JOIN.lastIndex;
                if (!KEY_LINE.exec(text)) break;
                at = end = KEY_LINE.lastIndex;
            }
        }
        // A header alone, or a documented one: left to the shapes below.
        if (end === start) continue;
        out += text.slice(from, m.index) + '[private key removed]';
        from = end;
        header.lastIndex = end;
    }
    return out + text.slice(from);
}

/** The text with every credential replaced by its kind: what an issue may show. */
export function maskCredentials(text: string): string {
    let out = maskKeyBlocks(text);
    for (const [kind, re] of CREDENTIAL_SHAPES)
        out = out.replace(new RegExp(re.source, 'g'), (m) =>
            notMasked(m) ? m : `[${kind} removed]`,
        );
    return out;
}

/**
 * A comment line that holds a database URL, matched whole by the sweep so
 * the comment mark reaches the code: ripgrep prints only the match. Only
 * this kind is read as an example when commented; a commented-out key of a
 * provider is still a real key.
 */
export const COMMENTED_DATABASE_URL =
    '^[ \\t]*(\\*|//|/\\*|#)[^\\n]{0,300}?' + DATABASE_URL.source;

/** Every credential in a line, by kind, with the text that matched. */
export function credentialMatches(
    line: string,
): { kind: string; match: string }[] {
    const out: { kind: string; match: string }[] = [];
    for (const [kind, re] of CREDENTIAL_SHAPES) {
        const all = new RegExp(re.source, 'g');
        let m: RegExpExecArray | null;
        while ((m = all.exec(line)))
            if (!notReported(m[0])) {
                out.push({ kind, match: m[0] });
                break;
            }
    }
    return out;
}

/**
 * A database URL whose host is a bare service name (postgres, db, redis):
 * a name that only resolves inside a compose network or a cluster, so the
 * password guards a development stack. Not a dotted name, an IP address or
 * a ${} interpolation.
 */
export function bareServiceHost(url: string): boolean {
    const host = /@([^\s:@'"/?#]+)(?::\d+)?(?:[/?#]|$)/.exec(url)?.[1];
    return !!host && /^[a-z][a-z0-9_-]*$/i.test(host);
}

/**
 * A database URL whose password looks generated: 10 characters or more with
 * letters and digits, and not one everybody guesses.
 */
export function generatedPassword(url: string): boolean {
    const pw = /^[a-z][a-z0-9+.-]*:\/\/[^\s:@/]*:([^\s@]+)@/i.exec(url)?.[1];
    return (
        !!pw &&
        pw.length >= 10 &&
        /[a-z]/i.test(pw) &&
        /\d/.test(pw) &&
        !weakPassword(url)
    );
}

/**
 * A database URL whose password is one everybody guesses (postgres, admin,
 * test, dev, 123456): a development stack's, not a real secret. Read from
 * the text that matched; the value is never kept.
 */
export function weakPassword(url: string): boolean {
    const pw = /^[a-z][a-z0-9+.-]*:\/\/[^\s:@/]*:([^\s@]+)@/i.exec(url)?.[1];
    return (
        !!pw &&
        /^(postgres(ql)?|mysql|mariadb|mongo(db)?|redis|rabbit(mq)?|guest|admin|root|user|app|test(ing)?|dev|local|demo|sample|default|secret|pass(w0rd|word)?\d*|1234\d*|qwerty|letmein)$/i.test(
            pw,
        )
    );
}

/** The line is a code comment: `*`, `//`, `/*` or `#` first. */
export function commentExample(line: string): boolean {
    return /^\s*(\*|\/\/|\/\*|#)/.test(line);
}

const SEQUENTIAL = (() => {
    const runs = [
        'abcdefghijklmnopqrstuvwxyz',
        '0123456789',
        'zyxwvutsrqponmlkjihgfedcba',
        '9876543210',
    ];
    return runs.flatMap((r) =>
        Array.from({ length: r.length - 5 }, (_, i) => r.slice(i, i + 6)),
    );
})();

/**
 * A provider-shaped value that looks made up: a long run of one character
 * (ghp_aaaa…), a sequential run (abcdef, 123456), few distinct characters
 * in a long value, or one that repeats across this sweep (3 or more places
 * or 2 or more files). The match is read here and never kept. A database URL
 * has its own rules and is never judged by this.
 */
export function looksLikeFixture(
    kind: string,
    match: string,
    repeat: { places: number; files: number } = { places: 1, files: 1 },
): boolean {
    if (kind === 'database URL with a password') return false;
    if (repeat.places >= 3 || repeat.files >= 2) return true;
    if (/(.)\1{5,}/.test(match)) return true;
    const lower = match.toLowerCase();
    if (SEQUENTIAL.some((s) => lower.includes(s))) return true;
    return match.length >= 30 && new Set(match).size < 8;
}
