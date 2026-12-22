import type { CountedReport } from './report-changes';

/**
 * Serious cloud problems this scan read that the last good read of the same
 * account did not have: what is worth telling someone who did not ask.
 *
 * A check is new when it had no failing resource before, or fails on more of
 * them now. Names are not compared: servers get new ones at every deploy. The
 * first read of a module is a picture, never news, and an earlier read that
 * was cut or refused is skipped, so a repaired sign-in announces nothing old.
 * Pure, no I/O.
 */
type Account = NonNullable<CountedReport['accounts']>[number];
type Finding = NonNullable<Account['findings']>[number];

const severe = (f: Finding) =>
    f.severity === 'critical' || f.severity === 'high';
const checkOf = (f: Finding) => `${f.module}|${f.kind}|${f.title}`;
/** "12 servers" and "at least 12 servers" are twelve; a name is one. */
const amount = (f: Finding) =>
    Number(/^(?:at least )?(\d+) [a-z]/.exec(f.resource ?? '')?.[1] ?? 1);

/** Severe checks of a module and on how many resources each fails. */
function checks(account: Account, module: string) {
    const found = new Map<string, number>();
    for (const f of account.findings ?? [])
        if (f.module === module && severe(f))
            found.set(checkOf(f), (found.get(checkOf(f)) ?? 0) + amount(f));
    return found;
}

/** Whether the account's read of `module` holds everything severe in it. */
function readInFull(account: Account, module: string): boolean {
    if (account.modules?.[module] !== 'read') return false;
    const kept = account.findings ?? [];
    // Findings are kept worst first: all severe, and more were found.
    if (account.total > kept.length && kept.every(severe)) return false;
    const c = account.coverage;
    if (module === 'threats') return !c?.threats?.incomplete;
    if (module === 'posture') return !c?.buckets?.notRead;
    const own = c?.[module as 'network' | 'access' | 'instances'];
    return !own?.notRead?.length;
}

/** How many severe checks are new or worse, over every account. */
export function cloudNews(
    now: CountedReport,
    /** Earlier reports of the repository, newest first. */
    earlier: CountedReport[],
): number {
    let news = 0;
    for (const account of now.accounts ?? [])
        for (const [module, state] of Object.entries(account.modules ?? {})) {
            if (state !== 'read') continue;
            const before = earlier
                .flatMap((r) => r.accounts ?? [])
                .find(
                    (a) =>
                        a.connectionId === account.connectionId &&
                        readInFull(a, module),
                );
            if (!before) continue;
            const had = checks(before, module);
            for (const [check, n] of checks(account, module))
                if (n > (had.get(check) ?? 0)) news++;
        }
    return news;
}
