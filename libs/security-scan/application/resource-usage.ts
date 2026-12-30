import { redactSecrets } from '@libs/llm/review-error-diagnostics';
import type { SandboxInstance } from '@libs/sandbox/domain/contracts/sandbox.provider';
import { shSingleQuote } from '@libs/code-review/infrastructure/adapters/services/shell-quote';
import type { AccountSummary } from '../domain/application-report';
import { RESOURCE_NAME } from '../domain/cloud-facts';
import { maskCredentials } from '../domain/credential-shapes';
import { isDeepScanDeniedPath } from '../domain/data-manifest';

/** Resources looked up per scan, and places kept per resource. */
export const USAGE_RESOURCES = 15;
export const USAGE_PLACES = 3;
const NAME = RESOURCE_NAME;
// oxlint-disable-next-line no-control-regex -- strip C0 controls from repository lines
const CONTROLS = /[\x00-\x1f\x7f]/g;

/**
 * Where the repository's own code (not its Terraform) names the cloud
 * resources the account read found, so the review can say what each one is
 * for. Deterministic, read-only, capped; a line is kept redacted and short.
 */
export async function resourceUsage(
    sandbox: Pick<SandboxInstance, 'run' | 'repoDir'>,
    accounts: AccountSummary[],
    signal?: AbortSignal,
): Promise<void> {
    const names = [
        ...new Set(
            accounts.flatMap((a) =>
                a.findings
                    .flatMap((f) => [f.resource, ...(f.resources ?? [])])
                    .filter((r) => NAME.test(r)),
            ),
        ),
    ].slice(0, USAGE_RESOURCES);
    const found = new Map<
        string,
        { file: string; line: number; text: string }[]
    >();
    for (const name of names) {
        signal?.throwIfAborted();
        const result = await sandbox
            .run(
                'git -C ' +
                    shSingleQuote(sandbox.repoDir) +
                    ' grep -n -I -F --max-count=1 -e ' +
                    shSingleQuote(name) +
                    " -- . ':!*.tf' ':!*.tfvars' ':!*.tfstate*' | head -n " +
                    // Credential files are dropped below: room for the rest.
                    USAGE_PLACES * 5,
                { timeoutMs: 10_000, signal },
            )
            .catch(() => undefined);
        const places = (result?.stdout ?? '')
            .split('\n')
            .map((row) => /^([^:]{1,200}):(\d{1,7}):(.*)$/.exec(row))
            .filter((m): m is RegExpExecArray => !!m)
            .filter(([, file]) => !isDeepScanDeniedPath(file))
            .slice(0, USAGE_PLACES)
            .map(([, file, line, text]) => ({
                file: file.replace(CONTROLS, ' '),
                line: Number(line),
                text: maskCredentials(
                    redactSecrets(text.replace(CONTROLS, ' ').trim()),
                )
                    .slice(0, 160)
                    .toWellFormed(),
            }));
        if (places.length) found.set(name, places);
    }
    for (const account of accounts)
        for (const finding of account.findings) {
            // A grouped row names its places in resources: keep where the code
            // names each of them, once per file and line.
            const places = [finding.resource, ...(finding.resources ?? [])]
                .flatMap((name) => found.get(name) ?? [])
                .filter(
                    (p, i, all) =>
                        all.findIndex(
                            (q) => q.file === p.file && q.line === p.line,
                        ) === i,
                )
                .slice(0, USAGE_PLACES * 2);
            if (places.length) finding.usedIn = places;
        }
}
