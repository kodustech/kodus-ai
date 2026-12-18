import type { SandboxInstance } from '@libs/sandbox/domain/contracts/sandbox.provider';
import { shSingleQuote } from '@libs/code-review/infrastructure/adapters/services/shell-quote';
import { credentialKind, KNOWN_KEY_FORMAT } from '../domain/credential-shapes';

/** Places kept per sweep, and per file. */
export const SWEEP_PLACES = 30;
const PER_FILE = 3;
// Tests, fixtures and examples often carry a real-looking value on purpose:
// one step less urgent, still a credential if it is live.
const SAMPLE =
    /(^|\/)(tests?|__tests__|spec|fixtures?|examples?|samples?|docs?)\/|\.(spec|test)\.|\.example$|\.sample$/i;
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
): Promise<SecretRisk[]> {
    const result = await sandbox
        .run(
            'rg --no-ignore --hidden --glob ' +
                shSingleQuote('!.git') +
                ' --glob ' +
                shSingleQuote('!**/node_modules/**') +
                ' --max-filesize 1M --max-columns 5000 --with-filename -n -o --no-heading --max-count ' +
                PER_FILE +
                ' -e ' +
                shSingleQuote(KNOWN_KEY_FORMAT) +
                ' -- ' +
                shSingleQuote(sandbox.repoDir) +
                ' | head -n 400',
            { timeoutMs: 30_000, signal },
        )
        .catch(() => undefined);
    const root = sandbox.repoDir.replace(/\/+$/, '') + '/';
    const risks: SecretRisk[] = [];
    const seen = new Set<string>();
    for (const row of (result?.stdout ?? '').split('\n')) {
        const m = /^(.{1,400}?):(\d{1,7}):(.+)$/.exec(row);
        if (!m) continue;
        const kind = credentialKind(m[3]);
        if (!kind) continue;
        const path = (m[1].startsWith(root) ? m[1].slice(root.length) : m[1])
            .replace(/^\.\//, '')
            .replace(CONTROLS, ' ');
        const key = path + '\0' + kind;
        if (seen.has(key)) continue;
        seen.add(key);
        const keyId =
            kind === 'AWS access key'
                ? /\bAKIA[0-9A-Z]{16}\b/.exec(m[3])?.[0]
                : undefined;
        risks.push({
            rule: 'repository-secret',
            severity: SAMPLE.test(path) ? 'medium' : 'high',
            path,
            line: Number(m[2]),
            facts: [kind],
            ...(keyId
                ? { keyId, hint: keyId.slice(0, 4) + '…' + keyId.slice(-4) }
                : {}),
        });
        if (risks.length >= SWEEP_PLACES) break;
    }
    return risks;
}

/** The repository's own inventory, with what the sweep found in it. */
export function withSecrets<T extends object>(
    source: T,
    risks: SecretRisk[],
): T & { secretRisks?: SecretRisk[] } {
    return risks.length ? { ...source, secretRisks: risks } : source;
}
