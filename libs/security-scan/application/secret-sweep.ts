import type { SandboxInstance } from '@libs/sandbox/domain/contracts/sandbox.provider';
import { shSingleQuote } from '@libs/code-review/infrastructure/adapters/services/shell-quote';
import {
    bareServiceHost,
    COMMENTED_DATABASE_URL,
    commentExample,
    credentialMatches,
    KNOWN_KEY_FORMAT,
    weakPassword,
} from '../domain/credential-shapes';
import { SAMPLE_PATH } from '../domain/repository-checks';

/** Places kept per sweep, and per file; matches read before ranking. */
export const SWEEP_PLACES = 30;
const PER_FILE = 3;
const READ_ROWS = 2000;
// oxlint-disable-next-line no-control-regex -- strip C0 controls from paths
const CONTROLS = /[\x00-\x1f\x7f]/g;

export type SecretRisk = {
    rule: 'repository-secret';
    severity: 'high' | 'medium';
    path: string;
    line: number;
    /** The kind only: the value is the secret and is never kept. */
    facts: [string];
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

const tier = (r: SecretRisk) => (r.severity === 'high' ? 0 : 1);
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
    if (SAMPLE_PATH.test(path)) return true;
    if (kind !== 'database URL with a password') return false;
    return (
        weakPassword(match) && (bareServiceHost(match) || commentExample(line))
    );
}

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
            found.push({
                rule: 'repository-secret',
                severity: isSample(path, kind, match, m[3]) ? 'medium' : 'high',
                path,
                line: Number(m[2]),
                facts: [kind],
                ...(keyId
                    ? { keyId, hint: keyId.slice(0, 4) + '…' + keyId.slice(-4) }
                    : {}),
            });
        }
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
    // Real places first, so test and example files cannot push a real key
    // out; then AWS keys, then by path and line: nothing depends on the
    // order ripgrep read the files in.
    const ranked: Sweep = risks
        .sort(
            (a, b) =>
                tier(a) - tier(b) || awsFirst(a) - awsFirst(b) || byPlace(a, b),
        )
        .slice(0, SWEEP_PLACES);
    // More places than kept, or more matches than read.
    if (risks.length > SWEEP_PLACES || rows.length >= READ_ROWS)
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
