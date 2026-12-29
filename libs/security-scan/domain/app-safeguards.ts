import { isDevPlace } from './dev-place';

/**
 * Protections an application needs and its code does not show, read from
 * lines a search found: nothing here runs, and no line's text is kept, only
 * our words, a path, a line and a database role's name.
 *
 * Absence is said for the repository as a whole and never as a proven hole:
 * the limit may sit in a proxy or a sign-in provider no file mentions.
 */
export type SafeguardRule =
    | 'signin-no-attempt-limit'
    | 'db-write-everything'
    | 'db-reader-can-write'
    | 'chat-stored-unmasked';

export type SafeguardRisk = {
    rule: SafeguardRule;
    severity: 'medium' | 'low';
    path: string;
    line?: number;
    /** A database role, only when it passes `named`. */
    name?: string;
    facts?: string[];
};

export type SearchRow = { path: string; line: number };

/**
 * What each search looks for, as ripgrep reads it (case-insensitive).
 * Broad on the protections, narrow on what needs one: a protection the search
 * misses is a false alarm, one it sees by mistake only a quiet row.
 */
export const SAFEGUARD_SEARCHES = {
    /** The application checks a password itself; a hosted sign-in does not. */
    password: String.raw`\bbcrypt(?:js)?\.compare(?:Sync)?\(|\bcompare(?:Sync)?\([^)]*password|\bargon2\.verify\(|\bcheck_password(?:_hash)?\(|\bpassword_verify\(|\bcheckpw\(|\bCompareHashAndPassword\(|\bpasswordEncoder\.matches\(|\bBCrypt\.(?:Verify|checkpw)\(|\bPasswordSignInAsync\(|\bAuth::attempt\(|\bhas_secure_password\b|\bvalid_password\?`,
    limit: String.raw`rate[-_ ]?limit|throttl|limit_req|rate_based_statement|\blockout\b|lock_?out|:lockable\b|\baxes\b|rack.?attack|bucket4j|tollbooth|slowapi|(?:failed|login|signin|sign_in)_?(?:login|signin|sign_in)?_?attempts?\b|max_?attempts?_?(?:login|signin)|\brecaptcha\b|\bhcaptcha\b|\bturnstile\b`,
    secondStep: String.raw`\btotp\b|\botplib\b|\bspeakeasy\b|\bpyotp\b|two_?-?factor|\b2fa\b|\bmfa\b|webauthn|passkey|django_otp|verification_?code`,
    model: String.raw`\.(?:chat\.completions|responses|messages)\.(?:create|stream)\(|\bgenerateContent(?:Stream)?\(|\bgenerate_content\(|\b(?:generateText|streamText)\(|\bChat(?:OpenAI|Anthropic|VertexAI|GoogleGenerativeAI)\(`,
    chatStore: String.raw`\b(?:chat_?|conversation_?)?(?:messages?|conversations?|chats?|transcripts?)(?:_?(?:repo|repository|model|store|collection))?\.(?:insert\w*|save|create|createMany|add|bulkWrite|push_to_db)\(|\bINSERT\s+INTO\s+\S*(?:message|conversation|chat|transcript)`,
    mask: String.raw`redact|mask_?(?:secret|pii|sensitive|credential|token)|sanitize_?(?:secret|pii|message|chat)|scrub|presidio|\bdlp\b|remove_?(?:secret|pii)`,
} as const;
export type SafeguardSearch = keyof typeof SAFEGUARD_SEARCHES;

/** Rows per search; undefined when it did not run to the end. */
export type SafeguardRows = Partial<Record<SafeguardSearch, SearchRow[]>>;

/** The start of a statement, so prose about a grant is not read as one. */
const PRIVILEGE = String.raw`(?:GRANT|REVOKE)\s+(?:GRANT\s+OPTION\s+FOR\s+)?(?:ALL|SELECT|INSERT|UPDATE|DELETE|TRUNCATE|REFERENCES|TRIGGER|MAINTAIN|CREATE|DROP|ALTER|INDEX|EXECUTE|USAGE)\b`;

/**
 * A statement that gives or takes a database privilege, over several lines
 * too. A comment that holds one is matched first, as a comment, so what it
 * says is never read as a statement.
 */
export const GRANT_SEARCH =
    String.raw`(?m:^|;)[ \t]*(?:--(?:[ \t]|(?:GRANT|REVOKE)\b)|//|#|\*[ \t])[^\n]*\b${PRIVILEGE}` +
    String.raw`|--${PRIVILEGE}` +
    String.raw`|/\*(?:[^*]|\*+[^*/])*\b${PRIVILEGE}(?:[^*]|\*+[^*/])*\*+/` +
    String.raw`|\b${PRIVILEGE}[\w\s,()]{0,200}?\s+ON\s+[\w\s.*"\x60,]{1,200}?\s+(?:TO|FROM)\s+["'\x60]?[\w-]{1,63}`;

const GRANT =
    /^(GRANT|REVOKE)\s+([\w\s,()]{2,200}?)\s+ON\s+([\w\s.*"`,]{1,200}?)\s+(?:TO|FROM)\s+["'`]?([\w-]{1,63})/i;
const WRITES = ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'];
const writesIn = (privileges: string) =>
    /\bALL\b/i.test(privileges)
        ? WRITES
        : WRITES.filter((w) => new RegExp(`\\b${w}\\b`, 'i').test(privileges));
/** Every table of a schema, now or from now on, or of a MySQL database. */
const EVERYTHING = /^(?:ALL\s+TABLES\b|TABLES$|[\w"`]*\*?\.\*$|\*\.\*$)/i;
/** A role whose name says it reads. */
const READER =
    /(?:^|[_-])(?:ro|read|reader|readonly|read_only|report|reports|reporting|analytics|dashboard|query|viewer|bi|metabase|grafana|looker|superset)(?:[_-]|$)/i;

/**
 * Grants that let a database role change what it may only need to read. A
 * privilege taken back later in the same file, on the same target, is not
 * reported. Statements come in the order of the file.
 */
export function grantRisks(
    statements: (SearchRow & { text: string })[],
): SafeguardRisk[] {
    const open = new Map<string, SafeguardRisk>();
    const held = new Map<string, Set<string>>();
    for (const { path, line, text } of statements) {
        const m = GRANT.exec(text.replace(/\s+/g, ' ').trim());
        if (!m) continue;
        const [, verb, privileges, on, role] = m;
        const writes = writesIn(privileges);
        // Taking back the right to pass a privilege on leaves the privilege.
        if (!writes.length || /\bOPTION\s+FOR\b/i.test(privileges)) continue;
        const target = on.replace(/["`]/g, '').toLowerCase();
        const key = [path, role.toLowerCase(), target].join('\0');
        if (/revoke/i.test(verb)) {
            const left = held.get(key);
            writes.forEach((w) => left?.delete(w));
            if (!left?.size) open.delete(key);
            continue;
        }
        // Sequences, functions and schemas hold no rows to change.
        if (/^(?:ALL )?(?:SEQUENCE|FUNCTION|SCHEMA|ROUTINE|TYPE)/i.test(on))
            continue;
        const everything = EVERYTHING.test(on.trim());
        const reader = READER.test(role);
        if (!everything && !reader) continue;
        held.set(key, new Set([...(held.get(key) ?? []), ...writes]));
        open.set(key, {
            rule: reader ? 'db-reader-can-write' : 'db-write-everything',
            severity: reader ? 'medium' : 'low',
            path,
            line,
            name: role,
            facts: [
                everything ? 'every table' : 'some tables',
                /\bALL\b/i.test(privileges) ? 'all privileges' : 'can write',
            ],
        });
    }
    // One row per role and file: ten tables are one decision.
    const rows = new Map<string, SafeguardRisk>();
    for (const risk of open.values()) {
        const key = [risk.path, risk.name].join('\0');
        const seen = rows.get(key);
        if (!seen || risk.facts?.[0] === 'every table') rows.set(key, risk);
    }
    return [...rows.values()];
}

/** The application's own code, not its tests or its samples. */
export const live = <T extends SearchRow>(rows: T[]) =>
    rows.filter((r) => !isDevPlace(r.path));

/**
 * One row per missing protection, at the place that needs it. A search that
 * did not finish says nothing: its absence is not known.
 */
export function missingSafeguards(rows: SafeguardRows): SafeguardRisk[] {
    const risks: SafeguardRisk[] = [];
    const signIn = live(rows.password ?? []);
    if (signIn.length && rows.limit && !live(rows.limit).length)
        risks.push({
            rule: 'signin-no-attempt-limit',
            severity: 'medium',
            ...signIn[0],
            facts:
                rows.secondStep && !live(rows.secondStep).length
                    ? ['no second sign-in step found either']
                    : [],
        });
    const stored = live(rows.chatStore ?? []);
    if (
        stored.length &&
        live(rows.model ?? []).length &&
        rows.mask &&
        !live(rows.mask).length
    )
        risks.push({
            rule: 'chat-stored-unmasked',
            severity: 'low',
            ...stored[0],
        });
    return risks;
}
