/**
 * Credentials by their published shapes: one list for every place the scan
 * looks for them (the pattern scan that guides the auditors, agent files,
 * the repository sweep). A name like "token" is not enough: only a value
 * that looks issued counts. Each source is valid in JavaScript and in
 * ripgrep, and none is told what the value was: the value is the secret.
 */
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
    [
        'database URL with a password',
        /\b(postgres(ql)?|mysql|mongodb(\+srv)?|redis|rediss|amqps?):[/][/][^\s:@'"/]{1,64}:[^\s:@'"/$<{]{6,128}@(\[[0-9a-fA-F:]{2,39}\]|[^\s:@'"/?#\[]{1,253})/,
    ],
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
