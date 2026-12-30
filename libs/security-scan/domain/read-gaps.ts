/**
 * What an application context scan could not read, so no view shows it as
 * clean (see ApplicationReport): a cloud account that refused or only partly answered, packages
 * never matched against advisories, files left out of the inventory. Pure:
 * the web bundles it.
 */

export type ReadGap =
    | 'cloud'
    | 'advisories'
    | 'alerts-off'
    | 'packages'
    | 'no-lockfile'
    | 'containers'
    | 'files'
    | 'agents'
    | 'secrets';

/** A gap shown on the overview: the stored ones plus `code`, computed at read time. */
export type ViewGap = ReadGap | 'code';

/** What a scan knows of how much of the code it read. */
export type CodeCoverage = {
    unitsTotal?: number;
    unitsDone?: number;
    /** Files read in part; absent on a scan stored before it was counted. */
    unitsPartly?: number;
    unitsFailed?: number;
    unitsSkippedByBudget?: number;
    notExaminedTotal?: number;
    mapFailedLanguages?: string[];
    filesBeyondPlan?: number;
};

/**
 * True when some of the code was not read. Computed from the scan's coverage
 * each time it is shown (never stored in `readGaps`), so older scans get it
 * too and the overview and the release gate use one definition.
 */
export function codeReadGap(coverage?: CodeCoverage): boolean {
    const c = coverage;
    if (!c) return false;
    return (
        (c.unitsFailed ?? 0) > 0 ||
        (c.unitsSkippedByBudget ?? 0) > 0 ||
        (c.notExaminedTotal ?? 0) > 0 ||
        (c.mapFailedLanguages?.length ?? 0) > 0 ||
        (c.filesBeyondPlan ?? 0) > 0 ||
        (c.unitsDone ?? 0) + (c.unitsFailed ?? 0) < (c.unitsTotal ?? 0)
    );
}

/**
 * How much of the code was read, against every file the scan could have
 * read: one that fell outside its plan is a file not read, never a second
 * count beside a full one ('6 of 6 files read, 1 left out').
 */
function filesRead(c: CodeCoverage) {
    const n = (v: number) => v.toLocaleString('en-US');
    const planned = c.unitsTotal ?? 0;
    const total = planned + (c.filesBeyondPlan ?? 0);
    const done = Math.min(planned, c.unitsDone ?? 0);
    const partly = Math.min(planned - done, c.unitsPartly ?? 0);
    return {
        total,
        text:
            `${n(done)} of ${n(total)} files read` +
            (partly ? ` in full, ${n(partly)} more in part` : ''),
    };
}

/**
 * The code line of a scan that did not read all of it: how much was read,
 * then why. Empty when nothing is missing or nothing is known.
 */
export function codeCoverageText(
    status: string,
    coverage?: CodeCoverage,
): string {
    if (!coverage || !codeReadGap(coverage)) return '';
    const { total, text } = filesRead(coverage);
    if (total <= 0) return '';
    const beyond = coverage.filesBeyondPlan ?? 0;
    const planRead = (coverage.unitsDone ?? 0) >= (coverage.unitsTotal ?? 0);
    const languages = coverage.mapFailedLanguages ?? [];
    return [
        `${text}.`,
        status === 'stopped_by_budget' &&
            'The scan stopped at the spending limit.',
        status === 'failed' && 'The scan failed.',
        // Only the plan is short: say so, or the missing file has no reason.
        status === 'completed' &&
            planRead &&
            beyond > 0 &&
            `${beyond.toLocaleString('en-US')} ${beyond === 1 ? 'was' : 'were'} not in this scan's plan.`,
        languages.length > 0 &&
            `The search for ${languages.join(', ')} files failed, so some may be missing.`,
    ]
        .filter(Boolean)
        .join(' ');
}

/**
 * What a banner or heading says of how much code was read, as '4 of 2,027
 * files read', or nothing when all of it was read (or nothing is known). A
 * scan that read a handful of files out of thousands is never shown as clean.
 */
export function coverageHeadline(scan: {
    coverage?: CodeCoverage;
}): string | undefined {
    const c = scan.coverage;
    if (!c || !codeReadGap(c) || (c.unitsTotal ?? 0) <= 0) return undefined;
    return filesRead(c).text;
}

/** What the cloud account says about itself; see AccountSummary. */
export type AccountStateInput = {
    status: string;
    cause?: string;
    signIn?: string;
    coverage?: {
        buckets?: { read: number; total: number };
        threats?: { source?: string; capped?: boolean; incomplete?: unknown };
        instances?: { capped?: boolean };
        activity?: { capped?: boolean };
        network?: { capped?: boolean };
        access?: { capped?: boolean };
    };
};

/** The account was opened, and holds more than the scan read of it. */
export function accountCut({
    coverage,
}: Pick<AccountStateInput, 'coverage'>): boolean {
    const { buckets, threats, instances, activity, network, access } =
        coverage ?? {};
    return (
        [threats, instances, activity, network, access].some(
            (read) => read?.capped,
        ) ||
        !!threats?.incomplete ||
        threats?.source === 'none' ||
        (!!buckets && buckets.read < buckets.total)
    );
}

/** The causes of a refused sign-in: the account was never opened. */
const SIGN_IN_CAUSES = new Set([
    'issuer-changed',
    'token-rejected',
    'trust-denied',
    'expired',
    'signer-unavailable',
    'network',
    'kodus-address',
    'kodus-signer',
    'aws-unavailable',
    'provider-refused',
    'unknown',
]);

/**
 * One state per cloud account, the same on every screen: Read, Partly read
 * (signed in, some modules or buckets not read) or Not read (the sign-in or
 * the read failed). A failed sign-in is never 'Partly read'.
 */
export function accountState(
    account: AccountStateInput,
): 'read' | 'partial' | 'failed' {
    if (account.status === 'failed' || account.signIn) return 'failed';
    if (
        account.status === 'partial' &&
        account.cause &&
        SIGN_IN_CAUSES.has(account.cause)
    )
        return 'failed';
    return account.status === 'partial' ? 'partial' : 'read';
}

/**
 * The cloud row of the overview, from the accounts: all not read is 'Not
 * checked', some is 'Partly checked: 1 of 2 accounts not read', and one read
 * only in part is 'Partly checked'. Undefined when every account was opened
 * and not cut: the stored gaps decide then.
 */
export function cloudAreaState(
    accounts: AccountStateInput[] | undefined,
): string | undefined {
    if (!accounts?.length) return undefined;
    const failed = accounts.filter((a) => accountState(a) === 'failed').length;
    if (!failed)
        return accounts.some(accountCut) ? 'Partly checked' : undefined;
    if (failed === accounts.length) return 'Not checked';
    return `Partly checked: ${failed} of ${accounts.length} accounts not read`;
}

/**
 * One line per area on what was read: 'Read 312 Terraform files: no issues'
 * only when all of it was read and nothing was found; with a gap, 'Read 280 of
 * 312 Terraform files: 2 issues. 32 not read.'. `total` is what was found.
 */
export function areaReadLine(input: {
    unit: string;
    read: number;
    total?: number;
    issues: number;
    gap: boolean;
    /** What was found, singular and plural: 'issue' and 'issues' unless said. */
    noun?: [string, string];
    /** Files not read, named after the count (up to 5). */
    unreadPaths?: string[];
}): string | undefined {
    const n = (v: number) => v.toLocaleString('en-US');
    const total = Math.max(input.total ?? input.read, input.read);
    const [one, many] = input.noun ?? ['issue', 'issues'];
    const issues =
        input.issues === 1 ? `1 ${one}` : `${n(input.issues)} ${many}`;
    if (total > input.read) {
        const paths = input.unreadPaths?.length
            ? `: ${input.unreadPaths.slice(0, 5).join(', ')}`
            : '';
        return `Read ${n(input.read)} of ${n(total)} ${input.unit}: ${issues}. ${n(total - input.read)} not read${paths}.`;
    }
    if (input.gap) return undefined;
    if (input.read <= 0) return undefined;
    // Read, and not clean: the issues are in the list, never counted twice.
    if (input.issues > 0) return `Read ${n(input.read)} ${input.unit}.`;
    return `Read ${n(input.read)} ${input.unit}: no ${many}`;
}

/** What made a source partial; the fields a scan before the split lacks. */
type CauseSource = {
    partial?: boolean;
    partialCauses?: {
        packages?: boolean;
        containers?: boolean;
        terraform?: boolean;
        other?: boolean;
    };
};

/**
 * Which areas a source's partial read touched. A scan from before the causes
 * were recorded cannot say, so its one flag counts against both lists.
 */
export function partialAreas(source: CauseSource): {
    packages: boolean;
    containers: boolean;
    terraform: boolean;
    other: boolean;
    unknown: boolean;
} {
    const c = source.partialCauses;
    if (!c)
        return {
            packages: !!source.partial,
            containers: !!source.partial,
            terraform: !!source.partial,
            other: false,
            unknown: !!source.partial,
        };
    return {
        packages: !!c.packages,
        containers: !!c.containers,
        terraform: !!c.terraform,
        other: !!c.other,
        unknown: false,
    };
}

export function readGaps(report: {
    partial: boolean;
    catalog: boolean;
    sources: {
        packages: unknown[];
        partial: boolean;
        partialCauses?: CauseSource['partialCauses'];
        advisoriesChecked?: boolean;
        advisoriesFailed?: boolean;
        secretsMore?: boolean;
        secretsUnread?: boolean;
        agentsMore?: boolean;
        agentsIncomplete?: boolean;
        agentCoverage?: Record<string, { found: number; read: number }>;
        manifestsWithoutLock?: string[];
    }[];
    accounts?: Pick<AccountStateInput, 'status' | 'coverage'>[];
    buckets?: { status: string }[];
}): ReadGap[] {
    const gaps: ReadGap[] = [];
    // A bucket the account did not answer for is the account's gap: said as
    // files not read, it would send the reader to the code.
    const cloud =
        report.accounts?.some((a) => a.status !== 'read' || accountCut(a)) ||
        report.buckets?.some((b) => b.status === 'unknown');
    if (cloud) gaps.push('cloud');
    const unchecked = report.catalog
        ? []
        : report.sources.filter(
              (s) => s.packages.length && !s.advisoriesChecked,
          );
    // OSV asked and not answering, or never asked (the check was off): what
    // to do differs.
    if (unchecked.some((s) => s.advisoriesFailed)) gaps.push('advisories');
    else if (unchecked.length) gaps.push('alerts-off');
    const areas = report.sources.map(partialAreas);
    const unlocked = report.sources.filter(
        (s) => s.manifestsWithoutLock?.length,
    );
    // Nothing listed is a check that did not happen; some listed, a part of
    // it. An action a workflow uses is not one of the packages declared.
    const listed = report.sources.some((s) =>
        ((s.packages ?? []) as ({ ecosystem?: string } | undefined)[]).some(
            (p) => p?.ecosystem !== 'GitHub Actions',
        ),
    );
    if (unlocked.length && !listed) gaps.push('no-lockfile');
    if (
        areas.some((a) => a.packages && !a.unknown) ||
        (unlocked.length && listed)
    )
        gaps.push('packages');
    if (areas.some((a) => (a.containers || a.terraform) && !a.unknown))
        gaps.push('containers');
    // The cause is unknown (an older scan) or unlisted, or the report is
    // partial and nothing says why: both lists may be short.
    if (
        areas.some((a) => a.unknown || a.other) ||
        (report.partial && !cloud && !report.sources.some((s) => s.partial))
    )
        gaps.push('files');
    if (
        report.sources.some(
            (s) =>
                s.agentsIncomplete ||
                s.agentsMore ||
                Object.values(s.agentCoverage ?? {}).some(
                    (c) => c.read < c.found,
                ),
        )
    )
        gaps.push('agents');
    if (report.sources.some((s) => s.secretsMore || s.secretsUnread))
        gaps.push('secrets');
    return gaps;
}

/** Each gap in a developer's words. */
export const READ_GAP_TEXT: Record<ViewGap, string> = {
    'cloud': 'a cloud account was not fully read',
    'advisories':
        'packages were not checked for vulnerabilities: the advisory lookup did not answer, run the scan again',
    'alerts-off':
        'packages were not checked for vulnerabilities: use Check now in Coverage, Dependencies',
    'packages':
        'the package list is incomplete: some packages or lockfiles were not listed or read',
    'no-lockfile':
        'the repository declares packages but has no lockfile, so none was checked for vulnerabilities: commit the lockfile and scan again',
    'containers':
        'some Dockerfiles, Compose, Kubernetes or Terraform files were not read',
    'files': 'some files were not read',
    'agents':
        'some AI agent files were not read, so the agent checks may be incomplete',
    'secrets':
        'possible secrets may be missing from the report: the search stopped early or found more places than it lists',
    'code': 'some of the code was not read, so the code findings are a sample',
};

/** Each agent file class as a noun that follows a count. */
export const AGENT_CLASS_NOUN: Record<string, string> = {
    workflows: 'workflow files',
    skills: 'skill files',
    mcp: 'MCP config files',
    settings: 'agent settings files',
    catalogs: 'plugin catalog files',
    instructions: 'instruction files',
};

/**
 * The agents gap in words. With the unread list on a source it names each
 * class that was cut and how many of its files were read; without it (an
 * older scan) it is the general text.
 */
export function agentGapText(report?: {
    sources?: {
        agentUnread?: unknown[];
        agentCoverage?: Record<string, { found: number; read: number }>;
    }[];
}): string {
    const sources = (report?.sources ?? []).filter(
        (s) => s.agentUnread?.length,
    );
    if (!sources.length) return READ_GAP_TEXT.agents;
    // No prototype: a class named like an Object method counts as any other.
    const total: Record<string, { found: number; read: number }> =
        Object.create(null);
    for (const s of sources)
        for (const [cls, c] of Object.entries(s.agentCoverage ?? {})) {
            const t = (total[cls] ??= { found: 0, read: 0 });
            t.found += c.found;
            t.read += c.read;
        }
    const cut = Object.entries(total).filter(([, c]) => c.read < c.found);
    if (!cut.length) return READ_GAP_TEXT.agents;
    return (
        'some AI agent files were not read: ' +
        cut
            .map(
                ([cls, c]) =>
                    `${Object.hasOwn(AGENT_CLASS_NOUN, cls) ? AGENT_CLASS_NOUN[cls] : cls} ${c.read} of ${c.found}`,
            )
            .join(', ')
    );
}

/**
 * Where each gap shows on the overview, so an area the scan only partly
 * read never shows as completed. Unpacked lockfiles and manifests leave
 * both the dependency and the infrastructure lists short.
 */
export const READ_GAP_AREAS: Record<
    ViewGap,
    ('code' | 'supply' | 'infrastructure' | 'cloud')[]
> = {
    'cloud': ['cloud'],
    'advisories': ['supply'],
    'alerts-off': ['supply'],
    'no-lockfile': ['supply'],
    'packages': ['supply'],
    'containers': ['infrastructure'],
    'files': ['supply', 'infrastructure'],
    'agents': ['infrastructure'],
    'secrets': ['infrastructure'],
    'code': ['code'],
};
