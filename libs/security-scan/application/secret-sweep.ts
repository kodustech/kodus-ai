import { createHash } from 'node:crypto';
import type { SandboxInstance } from '@libs/sandbox/domain/contracts/sandbox.provider';
import { shSingleQuote } from '@libs/code-review/infrastructure/adapters/services/shell-quote';
import {
    bareServiceHost,
    COMMENTED_DATABASE_URL,
    commentExample,
    credentialMatches,
    generatedPassword,
    KNOWN_KEY_FORMAT,
    looksLikeFixture,
    privateKeyBody,
    weakPassword,
} from '../domain/credential-shapes';
import { LOOKS_REAL_FACT, SAMPLE_PATH } from '../domain/repository-checks';

/** Places kept per sweep, and per file; matches read before ranking. */
export const SWEEP_PLACES = 30;
const PER_FILE = 3;
const READ_ROWS = 2000;
// oxlint-disable-next-line no-control-regex -- strip C0 controls from paths
const CONTROLS = /[\x00-\x1f\x7f]/g;

export type SecretRisk = {
    rule: 'repository-secret' | 'repository-secret-sample';
    /** Low for what looks like a development or sample value; old scans stored medium. */
    severity: 'high' | 'medium' | 'low';
    path: string;
    line: number;
    /** The kind only (then "development or sample"): the value is the secret and is never kept. */
    facts: string[];
    /** The same row in other languages of the docs: up to 20 paths, same line. */
    alsoIn?: string[];
    /** More copies than the 20 listed. */
    alsoInMore?: true;
    /**
     * An AWS access key's ID (AKIA…), never its secret: what the account's
     * Keys check asks about. Held in memory for that check, never stored:
     * the report keeps `hint` instead.
     */
    keyId?: string;
    /** The key ID's first and last four characters, to find it in the console. */
    hint?: string;
};

/** The places kept, and whether the checkout had more than those. */
export type Sweep = SecretRisk[] & {
    more?: true;
    /** The search did not finish: it timed out, or ripgrep reported an error. */
    incomplete?: 'timeout' | 'error';
};

const FOLLOW_UP_MAX = 20;
const LOCALE_DIR = /^[a-z]{2}(-[A-Z]{2})?$/;

/** The path with its docs locale directory replaced, and that locale. */
function localeOf(path: string): { norm: string; locale?: string } {
    const segs = path.split('/');
    const i = segs.findIndex(
        (seg, n) => n > 0 && segs[n - 1] === 'docs' && LOCALE_DIR.test(seg),
    );
    if (i < 0) return { norm: path };
    const locale = segs[i];
    segs[i] = '*';
    return { norm: segs.join('/'), locale };
}

const hashOf = (text: string) =>
    createHash('sha256').update(text).digest('hex');

/** An awk string literal. */
const awkString = (text: string) =>
    '"' + text.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';

/**
 * A private key header with nothing after it on its line: the key body is on
 * the next line. One bounded read of the first non-blank line after each
 * header, in the sandbox; only lines are printed, nothing is run. A line that
 * does not look like a key body drops the hit. When the read fails, every
 * hit stays: never hide on error.
 */
async function dropEmptyHeaders(
    sandbox: Pick<SandboxInstance, 'run'>,
    hits: { file: string; line: number }[],
    signal?: AbortSignal,
): Promise<Set<number>> {
    const dropped = new Set<number>();
    if (!hits.length) return dropped;
    const want = hits
        .map((h, i) => `want[${awkString(h.file + ':' + h.line)}]=${i};`)
        .join('');
    const program =
        `BEGIN{${want}} ` +
        'FNR==1{armed=0} ' +
        'armed && $0 !~ /^[ \t\r]*$/ {print armed-1 "\t" substr($0,1,200); armed=0} ' +
        '(FILENAME ":" FNR) in want {armed=want[FILENAME ":" FNR]+1}';
    const files = [...new Set(hits.map((h) => h.file))];
    const result = await sandbox
        .run(
            'awk ' +
                shSingleQuote(program) +
                ' ' +
                files.map(shSingleQuote).join(' '),
            {
                timeoutMs: 10_000,
                signal,
            },
        )
        .catch(() => undefined);
    if (!result || result.exitCode !== 0) return dropped;
    const next = new Map<number, string>();
    for (const row of result.stdout.split('\n')) {
        const t = /^(\d{1,3})\t(.*)$/.exec(row);
        if (t) next.set(Number(t[1]), t[2].trim());
    }
    hits.forEach((_, i) => {
        const body = next.get(i);
        const looksLikeKey =
            !!body &&
            (/^[A-Za-z0-9+/=]{40,}/.test(body) ||
                /^(Proc-Type|DEK-Info):/.test(body));
        if (!looksLikeKey) dropped.add(i);
    });
    return dropped;
}

const tier = (r: SecretRisk) =>
    r.severity === 'high' ? 0 : r.severity === 'medium' ? 1 : 2;
const awsFirst = (r: SecretRisk) => (r.facts[0] === 'AWS access key' ? 0 : 1);
const byPlace = (a: SecretRisk, b: SecretRisk) =>
    a.path < b.path
        ? -1
        : a.path > b.path
          ? 1
          : a.line - b.line ||
            (a.facts[0] < b.facts[0] ? -1 : a.facts[0] > b.facts[0] ? 1 : 0);

/**
 * Looks like a development or sample value: a test, example or env template
 * path; or a database URL whose password everybody guesses and whose host is
 * a bare service name or that sits in a code comment. A real-looking
 * password or a provider key is never demoted by its host, its comment or a
 * README, Compose file or docs path: those are the usual places a real key
 * leaks. Documentation placeholders were dropped before this.
 */
function isSample(path: string, kind: string, match: string, line: string) {
    // A database URL is judged here; a provider key in a test path waits for
    // its shape and repetition (see looksReal).
    if (kind !== 'database URL with a password') return false;
    if (SAMPLE_PATH.test(path)) return true;
    // A host that only resolves inside a Compose network or a cluster is a
    // development stack, unless the password looks generated.
    if (bareServiceHost(match)) return !generatedPassword(match);
    return weakPassword(match) && commentExample(line);
}

const SAMPLE_FACT = 'development or sample';

/** ripgrep's own exit code, echoed as the last line; never a match row. */
const EXIT_MARKER = /^kodus-rg-exit:(\d{1,3})$/;

/**
 * Every file of the checkout, not only the ones the auditors read: where a
 * credential by its published shape is written, by kind and line. The value
 * stays in the sandbox: nothing here keeps, logs or returns it. The one
 * exception is an AWS access key's ID, the public half of the key, returned
 * for the account's Keys check and dropped before the report is stored.
 */
export async function sweepSecrets(
    sandbox: Pick<SandboxInstance, 'run' | 'repoDir'>,
    signal?: AbortSignal,
): Promise<Sweep> {
    const result = await sandbox
        .run(
            '( rg --no-ignore --hidden --glob ' +
                shSingleQuote('!.git') +
                ' --glob ' +
                shSingleQuote('!**/node_modules/**') +
                ' --max-filesize 1M --max-columns 5000 --with-filename -n -o --no-heading --max-count ' +
                PER_FILE +
                ' -e ' +
                shSingleQuote(COMMENTED_DATABASE_URL) +
                ' -e ' +
                shSingleQuote(KNOWN_KEY_FORMAT) +
                ' -- ' +
                shSingleQuote(sandbox.repoDir) +
                ' ; echo "kodus-rg-exit:$?" ) | head -n ' +
                READ_ROWS,
            { timeoutMs: 30_000, signal },
        )
        .catch(() => undefined);
    const root = sandbox.repoDir.replace(/\/+$/, '') + '/';
    const lines = (result?.stdout ?? '').split('\n').filter(Boolean);
    // Only the last line can be the marker: a file's text comes with a
    // path:line: prefix, so it never matches the whole-line pattern.
    const last = lines.length
        ? EXIT_MARKER.exec(lines[lines.length - 1])
        : null;
    const rows = last ? lines.slice(0, -1) : lines;
    let incomplete: Sweep['incomplete'];
    if (!result) incomplete = 'timeout';
    else if (last) incomplete = last[1] === '2' ? 'error' : undefined;
    else if (rows.length < READ_ROWS) incomplete = 'timeout';
    const found: SecretRisk[] = [];
    // In memory only: the matched text's hash and, for a private key header
    // alone on its line, the file the sandbox reads next.
    const matchHash = new Map<SecretRisk, string>();
    const headerOnly = new Map<SecretRisk, string>();
    // A provider key in a test path: kept in memory until repetition is known.
    const inTestPath = new Map<SecretRisk, { kind: string; shape: boolean }>();
    for (const row of rows) {
        const m = /^(.{1,400}?):(\d{1,7}):(.+)$/.exec(row);
        if (!m) continue;
        const path = (m[1].startsWith(root) ? m[1].slice(root.length) : m[1])
            .replace(/^\.\//, '')
            .replace(CONTROLS, ' ');
        for (const { kind, match } of credentialMatches(m[3])) {
            const keyId =
                kind === 'AWS access key'
                    ? /\bAKIA[0-9A-Z]{16}\b/.exec(match)?.[0]
                    : undefined;
            const sample = isSample(path, kind, match, m[3]);
            const risk: SecretRisk = {
                rule: sample ? 'repository-secret-sample' : 'repository-secret',
                severity: sample ? 'low' : 'high',
                path,
                line: Number(m[2]),
                facts: sample ? [kind, SAMPLE_FACT] : [kind],
                ...(keyId
                    ? { keyId, hint: keyId.slice(0, 4) + '…' + keyId.slice(-4) }
                    : {}),
            };
            matchHash.set(risk, hashOf(kind + '\0' + match));
            if (
                kind !== 'database URL with a password' &&
                SAMPLE_PATH.test(path)
            )
                inTestPath.set(risk, {
                    kind,
                    shape: looksLikeFixture(kind, match),
                });
            if (kind === 'private key' && privateKeyBody(match) === 'empty')
                headerOnly.set(risk, m[1]);
            found.push(risk);
        }
    }
    // The same value in 3 places or 2 files is a shared fixture; one that
    // only looks made up by its shape is too. Anything else in a test file
    // stays above the samples.
    const repeats = new Map<string, { places: number; files: Set<string> }>();
    for (const r of found) {
        const h = matchHash.get(r)!;
        const seenAt = repeats.get(h) ?? { places: 0, files: new Set() };
        seenAt.places++;
        seenAt.files.add(r.path);
        repeats.set(h, seenAt);
    }
    for (const [r, { kind, shape }] of inTestPath) {
        const rep = repeats.get(matchHash.get(r)!)!;
        const fixture =
            shape ||
            looksLikeFixture(kind, '', {
                places: rep.places,
                files: rep.files.size,
            });
        Object.assign(
            r,
            fixture
                ? {
                      rule: 'repository-secret-sample',
                      severity: 'low',
                      facts: [kind, SAMPLE_FACT],
                  }
                : {
                      rule: 'repository-secret',
                      severity: 'medium',
                      facts: [kind, LOOKS_REAL_FACT],
                  },
        );
    }
    // Ripgrep reads in parallel: put the rows in a fixed order before the
    // first of each path and kind is kept, so the same checkout gives the
    // same places on every scan.
    found.sort(byPlace);
    const risks: SecretRisk[] = [];
    const seen = new Set<string>();
    for (const r of found) {
        const key = r.path + '\0' + r.facts[0] + '\0' + r.severity;
        if (seen.has(key)) continue;
        seen.add(key);
        risks.push(r);
    }
    // A header alone on its line: read the line after it, or keep the hit.
    const pending = risks
        .filter((r) => headerOnly.has(r))
        .slice(0, FOLLOW_UP_MAX);
    const drop = await dropEmptyHeaders(
        sandbox,
        pending.map((r) => ({ file: headerOnly.get(r)!, line: r.line })),
        signal,
    );
    const gone = new Set(pending.filter((_, i) => drop.has(i)));
    const kept = risks.filter((r) => !gone.has(r));
    risks.length = 0;
    // The same row in the language copies of the docs is one place.
    const groups = new Map<string, { r: SecretRisk; locale?: string }[]>();
    for (const r of kept) {
        const { norm, locale } = localeOf(r.path);
        const key = [r.facts[0], r.severity, matchHash.get(r), norm].join('\0');
        const list = groups.get(key) ?? [];
        list.push({ r, locale });
        groups.set(key, list);
    }
    for (const list of groups.values()) {
        list.sort(
            (a, b) =>
                Number(b.locale === 'en') - Number(a.locale === 'en') ||
                (a.r.path < b.r.path ? -1 : a.r.path > b.r.path ? 1 : 0),
        );
        const [first, ...rest] = list;
        if (rest.length)
            Object.assign(first.r, {
                alsoIn: rest.slice(0, 20).map((x) => x.r.path),
                ...(rest.length > 20 ? { alsoInMore: true as const } : {}),
            });
        risks.push(first.r);
    }
    risks.sort(byPlace);
    // Real places first, so test and example files cannot push a real key
    // out; then AWS keys, then by path and line: nothing depends on the
    // order ripgrep read the files in.
    const sorted = risks.sort(
        (a, b) =>
            tier(a) - tier(b) || awsFirst(a) - awsFirst(b) || byPlace(a, b),
    );
    const ranked: Sweep = sorted.slice(0, SWEEP_PLACES);
    // More matches than read, or a cut place that could matter: samples rank
    // last, so cutting only samples loses nothing a reader would act on.
    if (
        sorted.slice(SWEEP_PLACES).some((r) => r.severity !== 'low') ||
        rows.length >= READ_ROWS
    )
        ranked.more = true;
    if (incomplete) ranked.incomplete = incomplete;
    return ranked;
}

/** The repository's own inventory, with what the sweep found in it. */
export function withSecrets<T extends object>(
    source: T,
    risks: Sweep,
): T & {
    secretRisks?: SecretRisk[];
    secretsMore?: true;
    secretsUnread?: true;
} {
    if (!risks.length && !risks.incomplete) return source;
    return {
        ...source,
        ...(risks.length && { secretRisks: [...risks] }),
        ...(risks.more && { secretsMore: true as const }),
        ...(risks.incomplete && { secretsUnread: true as const }),
    };
}
