import type { AccountSummary } from './application-report';
import { kodusWorded } from './cloud-connection';
import type { VulnClass } from './surface/surface.types';

/**
 * Bucket-like names only: long enough not to match everywhere, and nothing a
 * shell, git or a prompt could read as more than a name.
 */
export const RESOURCE_NAME = /^[a-z0-9][a-z0-9._-]{4,62}$/;
/** Facts told per file, and files whose code is read again for them. */
export const FACTS_PER_FILE = 5;
export const CLOUD_REVISIT_FILES = 15;
// oxlint-disable-next-line no-control-regex -- strip C0 controls from the account name
const CONTROLS = /[\x00-\x1f\x7f]/g;
const rank = { critical: 0, high: 1, medium: 2, low: 3 } as const;

/**
 * What the account read found about the resources each file names, for the
 * auditors that read the file. Only Kodus wording reaches them: a resource
 * name that passes `RESOURCE_NAME`, the kind and severity, and a title only
 * when Kodus wrote it (S3 posture, IAM governance). Provider titles stay out: the auditor
 * runs tools, so provider text never reaches it.
 */
export function cloudFactsByFile(
    accounts: AccountSummary[] | undefined,
): Map<string, string[]> {
    const facts = new Map<string, { severity: number; text: string }[]>();
    for (const account of accounts ?? []) {
        const name = account.name.replace(CONTROLS, ' ').slice(0, 48);
        for (const f of account.findings) {
            if (!f.usedIn?.length) continue;
            // A grouped row carries its places in resources: each place is
            // told for the name its line holds.
            const names = RESOURCE_NAME.test(f.resource)
                ? [{ resource: f.resource, places: f.usedIn }]
                : (f.resources ?? [])
                      .filter((r) => RESOURCE_NAME.test(r))
                      .map((r) => ({
                          resource: r,
                          places: f.usedIn!.filter((p) => p.text.includes(r)),
                      }));
            const what = kodusWorded(f.source)
                ? f.title
                : `reported by ${f.source === 'GuardDuty' ? 'GuardDuty' : 'Security Hub'}`;
            for (const { resource, places } of names) {
                const text = `${resource} (account ${name}): ${f.kind ?? 'finding'}, ${f.severity}, ${what}`;
                for (const place of places) {
                    const list = facts.get(place.file) ?? [];
                    if (!list.some((l) => l.text === text))
                        list.push({ severity: rank[f.severity], text });
                    facts.set(place.file, list);
                }
            }
        }
    }
    return new Map(
        [...facts].map(([file, list]) => [
            file,
            list
                .sort((a, b) => a.severity - b.severity)
                .slice(0, FACTS_PER_FILE)
                .map((l) => l.text),
        ]),
    );
}

/** The facts for these files, worst first, once each. */
export function factsFor(
    byFile: ReadonlyMap<string, string[]> | undefined,
    files: string[],
): string[] {
    if (!byFile?.size) return [];
    return [...new Set(files.flatMap((f) => byFile.get(f) ?? []))].slice(
        0,
        FACTS_PER_FILE * 2,
    );
}

/**
 * Files that use a resource with a finding are read again even when their
 * blob did not change: the deployment changed under them.
 */
export function cloudRevisits(
    byFile: ReadonlyMap<string, string[]>,
): Array<{ filePath: string; vulnerabilityClass: VulnClass }> {
    // Only what changes the risk of the code: exposure, threats and what is
    // critical or high. Hygiene alone does not reopen a file.
    const serious = /: (exposure|threat), |, (critical|high), /;
    return [...byFile]
        .filter(([, facts]) => facts.some((f) => serious.test(f)))
        .map(([file]) => file)
        .slice(0, CLOUD_REVISIT_FILES)
        .flatMap((filePath) =>
            (['data_exposure', 'misconfiguration'] as const).map(
                (vulnerabilityClass) => ({ filePath, vulnerabilityClass }),
            ),
        );
}
