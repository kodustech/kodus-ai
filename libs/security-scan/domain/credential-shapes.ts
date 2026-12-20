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
    ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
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
    return /EXAMPLE|x{4}|(.)\1{7,}|dummy|fake|changeme|placeholder|your[_-]|:password@|:pass(word)?123@|:secret@/i.test(
        value,
    );
}

/**
 * A database URL that only opens a database on the same machine: a
 * developer's local password, not reported as a leak. It is still masked
 * wherever text is shown: the same password is often used elsewhere.
 */
const LOCAL_HOST =
    /:[/][/][^\s]*@(localhost|127(\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|host\.docker\.internal)(?![\w.-])/i;

const notReported = (value: string) =>
    isPlaceholder(value) || LOCAL_HOST.test(value);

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

/** The text with every credential replaced by its kind: what an issue may show. */
export function maskCredentials(text: string): string {
    let out = text;
    for (const [kind, re] of CREDENTIAL_SHAPES)
        out = out.replace(new RegExp(re.source, 'g'), (m) =>
            isPlaceholder(m) ? m : `[${kind} removed]`,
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
